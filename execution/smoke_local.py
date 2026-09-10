#!/usr/bin/env python3
"""Opt-in local-backend smoke using one disposable account, family and MP4.

Run inside the media container with its persistent media mount and ffmpeg:
  python /app/smoke_local.py --api-base https://haevn-preview.srv1306301.hstgr.cloud

All account/data operations use the public application API. No Firebase, direct
database access, provider downloads, email, AI or push registration are used.
Passwords, PINs, bearer tokens and playback URLs are never printed.
"""

import argparse
from contextlib import suppress
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import uuid

import local_media


class SmokeFailure(RuntimeError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None


def http(method, url, body=None, token=None, headers=None):
    request_headers = {"Content-Type": "application/json", **(headers or {})}
    if token:
        request_headers["Authorization"] = f"Bearer {token}"
    payload = json.dumps(body, allow_nan=False).encode() if body is not None else None
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(Request(url, data=payload, headers=request_headers, method=method), timeout=45) as response:
            raw = response.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise SmokeFailure("API response exceeded the smoke-test size bound")
            return response.status, raw, response.headers
    except HTTPError as error:
        try:
            return error.code, error.read(8192), error.headers
        finally:
            error.close()


def expect_json(label, result, statuses=(200,)):
    status, raw, _headers = result
    if status not in statuses:
        raise SmokeFailure(f"{label}: unexpected HTTP {status}")
    try:
        value = json.loads(raw)
    except (ValueError, TypeError) as error:
        raise SmokeFailure(f"{label}: invalid JSON") from error
    if not isinstance(value, dict):
        raise SmokeFailure(f"{label}: expected a JSON object")
    return value


def expect_status(label, result, statuses):
    if result[0] not in statuses:
        raise SmokeFailure(f"{label}: unexpected HTTP {result[0]}")


def expect_empty(label, result):
    if result[0] != 204 or result[1]:
        raise SmokeFailure(f"{label}: expected an empty HTTP 204")


def auth_identity(label, value, expected_uid=None, expected_email=None):
    token = value.get("token")
    user = value.get("user")
    if not isinstance(user, dict) or not isinstance(token, str) or not 1 <= len(token) <= 512:
        raise SmokeFailure(f"{label}: missing sign-in identity")
    # Better Auth register/login returns id; the app's child-exchange returns uid.
    uid = user.get("uid") or user.get("id")
    if not isinstance(uid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", uid):
        raise SmokeFailure(f"{label}: invalid user identifier")
    if user.get("uid") and user.get("id") and user["uid"] != user["id"]:
        raise SmokeFailure(f"{label}: conflicting user identifiers")
    if expected_uid is not None and uid != expected_uid:
        raise SmokeFailure(f"{label}: unexpected user identity")
    if expected_email is not None and str(user.get("email") or "").lower() != expected_email:
        raise SmokeFailure(f"{label}: unexpected account email")
    return token, uid


def run(arguments):
    base = arguments.api_base.rstrip("/")
    origin = urlparse(base)
    if (origin.scheme != "https" or not origin.hostname or origin.path or origin.query
            or origin.fragment or origin.username or origin.password):
        raise SmokeFailure("--api-base must be an HTTPS origin")
    media_root = Path(arguments.media_root).absolute()
    if not media_root.is_dir():
        raise SmokeFailure("The persistent media mount does not exist")
    run_id = uuid.uuid4().hex
    email = f"haevn-smoke-{run_id}@example.test"
    password = secrets.token_urlsafe(32)
    parent_name = f"Disposable Smoke {run_id[:10]}"
    child_name = f"SmokeChild{run_id[:12]}"
    parent_pin = str(secrets.randbelow(900_000) + 100_000)
    parent_uid = family_id = parent_token = child_id = child_token = None
    child_tokens = []
    parent_tokens = []
    identity_verified = False
    registration_attempted = False
    filename = f"smoke_g0_{run_id}.mp4"
    fixture_generation = None
    checks = []
    cleanup_errors = []
    failure = None
    stage = "readiness checks"

    def api(method, path, body=None, token=None):
        return http(method, base + path, body, token)

    def success(label):
        checks.append(label)
        print(json.dumps({"check": label, "ok": True}), flush=True)

    def expect_session(label, token, role):
        session = expect_json(label, api("GET", "/api/session", token=token)).get("session")
        if not isinstance(session, dict) or session.get("familyId") != family_id or session.get("role") != role:
            raise SmokeFailure(f"{label}: unexpected family session")

    def state(token):
        result = expect_json("Saved family state", api("GET", f"/api/families/{family_id}/state", token=token))
        if not isinstance(result.get("documents"), dict):
            raise SmokeFailure("Saved family state: document map missing")
        return result

    def verify_owned_family():
        if not identity_verified or family_id != f"family_{parent_uid}":
            raise SmokeFailure("Refusing cleanup outside the verified disposable account")
        root_record = state(parent_token)["documents"].get(f"families/{family_id}")
        if not isinstance(root_record, dict) or root_record.get("ownerId") != parent_uid:
            raise SmokeFailure("Disposable family ownership changed; cleanup refused")

    def save(token, operations, mutation_id=None):
        payload = {"mutationId": mutation_id or uuid.uuid4().hex, "operations": operations}
        result = expect_json("Save family data", api("POST", f"/api/families/{family_id}/data", payload, token))
        if result.get("saved") is not True or result.get("mutationId") != payload["mutationId"]:
            raise SmokeFailure("Save family data: the mutation was not acknowledged")
        return payload

    def child_login(pin, replay_check=False):
        login = expect_json("Child PIN login", api("POST", "/api/child-sessions", {"firstName": child_name, "pin": pin}))
        if login.get("familyId") != family_id or login.get("user", {}).get("id") != child_id:
            raise SmokeFailure("Child login returned an unexpected family or child")
        custom = login.get("customToken")
        if not isinstance(custom, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", custom):
            raise SmokeFailure("Child login did not issue a local one-time exchange token")
        exchanged = expect_json("Child session exchange", api("POST", "/api/auth/child-exchange", {"token": custom}))
        token, _uid = auth_identity("Child session exchange", exchanged, expected_uid=f"child_{child_id}"[:128])
        child_tokens.append(token)
        expect_session("Child active session", token, "child")
        if replay_check:
            expect_status("One-time child exchange replay", api("POST", "/api/auth/child-exchange", {"token": custom}), (401,))
        return token

    def signed_media(token, reference, video_id):
        body = {"media_reference": reference, "video_id": video_id, "contentGeneration": 0}
        value = expect_json("Private media URL", api("POST", "/api/haevn/media-url", body, token))
        url = value.get("videoUrl")
        if not isinstance(url, str):
            raise SmokeFailure("Private media URL was not returned")
        parsed = urlparse(url)
        if (parsed.scheme, parsed.netloc) != (origin.scheme, origin.netloc) or parsed.username or parsed.password:
            raise SmokeFailure("Private playback URL left the configured HTTPS origin")
        return url

    try:
        ready = expect_json("API readiness", api("GET", "/api/ready"))
        health = expect_json("Media readiness", api("GET", "/api/haevn/health"))
        if (ready.get("ok") is not True or health.get("storageBackend") != "local"
                or health.get("authenticationBackend") != "local" or health.get("localAuthorizationReady") is not True
                or health.get("localStorageConfigured") is not True):
            raise SmokeFailure("The deployment is not ready for local authentication and private storage")
        expect_status("Unauthenticated family session", api("GET", "/api/session"), (401,))
        success("local backend readiness and unauthenticated API rejection")

        stage = "create and verify disposable parent"
        registration_attempted = True
        registered = expect_json("Disposable registration", api("POST", "/api/auth/register", {
            "email": email, "password": password, "name": parent_name,
        }), (200, 201))
        parent_token, parent_uid = auth_identity("Disposable registration", registered, expected_email=email)
        parent_tokens.append(parent_token)
        authenticated = expect_json("Verify disposable identity", api("GET", "/api/auth/session", token=parent_token))
        auth_identity("Verify disposable identity", {"token": parent_token, "user": authenticated.get("user")}, parent_uid, email)
        identity_verified = True
        family_id = f"family_{parent_uid}"
        stage = "bootstrap disposable family"
        created = expect_json("Family bootstrap", api("POST", "/api/families/bootstrap", {"displayName": parent_name}, parent_token), (201,))
        if created.get("family", {}).get("id") != family_id:
            raise SmokeFailure("Bootstrap returned a family outside the disposable account")
        verify_owned_family()
        expect_session("Parent active session", parent_token, "parent")
        stage = "parent PIN and child profile"
        expect_empty("Set parent PIN", api("PUT", f"/api/families/{family_id}/parent-pin", {"pin": parent_pin}, parent_token))
        pin_check = expect_json("Verify parent PIN", api("POST", f"/api/families/{family_id}/parent-pin/verify", {"pin": parent_pin}, parent_token))
        if pin_check.get("valid") is not True:
            raise SmokeFailure("The newly configured parent PIN was rejected")
        child = expect_json("Create disposable child", api("POST", f"/api/families/{family_id}/children", {
            "name": child_name, "relationship": "Test child",
        }, parent_token), (201,))
        child_id = child.get("user", {}).get("id")
        pin = child.get("pin")
        if not isinstance(child_id, str) or not re.fullmatch(r"child_[a-f0-9-]{36}", child_id):
            raise SmokeFailure("Unexpected disposable child identifier")
        child_public = {"id": child_id, "name": child_name, "role": "child", "status": "active",
                        "avatarUrl": "/apple-touch-icon.png", "relationship": "Test child"}
        if not isinstance(pin, str) or not re.fullmatch(r"\d{6}", pin):
            raise SmokeFailure("The child PIN was not returned")
        wrong_pin = pin[:-1] + str((int(pin[-1]) + 1) % 10)
        expect_status("Wrong child PIN", api("POST", "/api/child-sessions", {"firstName": child_name, "pin": wrong_pin}), (401,))
        child_token = child_login(pin, replay_check=True)
        expect_status("Child creating another profile", api("POST", f"/api/families/{family_id}/children", {"name": "Forbidden"}, child_token), (403,))
        success("parent account, parent PIN, child login, exchange replay and role restrictions")

        stage = "child wishlist persistence"
        wish_id = f"wish_{run_id}"
        wish_path = f"families/{family_id}/wishes/{wish_id}"
        wish = {"id": wish_id, "text": "A disposable smoke-test science video", "status": "pending",
                "authorId": child_id, "authorName": child_name,
                "author": {"id": child_id, "name": child_name, "role": "child", "status": "active"},
                "contentGeneration": 0, "timestamp": datetime.now(timezone.utc).isoformat()}
        save(child_token, [{"path": wish_path, "data": wish, "merge": True}])
        if state(child_token)["documents"].get(wish_path, {}).get("text") != wish["text"]:
            raise SmokeFailure("Child wishlist did not persist")

        stage = "synthetic MP4 generation and local publish"
        with local_media.reserve_job(media_root, family_id, 1024 * 1024,
                int(os.getenv("MEDIA_LOCAL_MAX_TOTAL_BYTES", str(20 * 1024**3))),
                int(os.getenv("MEDIA_LOCAL_MAX_FAMILY_BYTES", str(5 * 1024**3))),
                int(os.getenv("MEDIA_LOCAL_MIN_FREE_BYTES", str(1024**3)))):
            with tempfile.TemporaryDirectory(prefix="smoke-", dir=media_root / ".tmp") as scratch:
                staged = Path(scratch) / filename
                subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=12", "-t", "2", "-c:v", "libx264",
                    "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(staged)],
                    check=True, timeout=20, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                first_bytes = staged.read_bytes()[:64]
                published = local_media.publish(media_root, family_id, filename, staged, 0, 1024 * 1024)
                fixture_generation = published["generation"]
        reference = f"{family_id}/{filename}"
        video_id = f"smoke_{run_id}"
        video_path = f"families/{family_id}/videos/{video_id}"
        note_path = f"families/{family_id}/videoNotes/{video_id}"
        video = {"id": video_id, "title": "Disposable synthetic playback test", "senderId": parent_uid,
                 "sender": {"id": parent_uid, "name": parent_name, "role": "parent", "status": "active"},
                 "recipientIds": [child_id], "recipients": [child_public], "comments": [],
                 "mediaReference": reference, "contentGeneration": 0, "importedFrom": "subscription"}
        stage = "saved video and parent-only note persistence"
        saved = save(parent_token, [{"path": video_path, "data": video, "merge": True},
            {"path": note_path, "data": {"comments": [{"text": "Disposable parent-only note"}], "contentGeneration": 0}, "merge": True}])
        # A retried committed mutation must be idempotent.
        replayed = expect_json("Committed save replay", api("POST", f"/api/families/{family_id}/data", saved, parent_token))
        if replayed.get("saved") is not True:
            raise SmokeFailure("A committed save could not be replayed")
        stage = "fresh parent login and saved reload"
        logged_in = expect_json("Fresh parent login", api("POST", "/api/auth/login", {"email": email, "password": password}))
        parent_token, _uid = auth_identity("Fresh parent login", logged_in, parent_uid, email)
        parent_tokens.append(parent_token)
        reloaded = state(parent_token)["documents"]
        if reloaded.get(video_path, {}).get("mediaReference") != reference or reloaded.get(wish_path, {}).get("text") != wish["text"]:
            raise SmokeFailure("Saved video or wishlist was missing after a fresh sign-in")
        child_documents = state(child_token)["documents"]
        if video_path not in child_documents or note_path in child_documents or child_documents[video_path].get("comments") != []:
            raise SmokeFailure("The child's saved state did not preserve parent-note privacy")
        success("wishlist and video saves survive a fresh sign-in while adult notes remain private")

        stage = "signed private byte-range playback"
        signed_child = signed_media(child_token, reference, video_id)
        signed_parent = signed_media(parent_token, reference, video_id)
        status, content, headers = http("GET", signed_child, headers={"Range": "bytes=0-63"})
        if status != 206 or content != first_bytes or headers.get("Cache-Control") != "private, no-store":
            raise SmokeFailure("Signed private byte-range playback did not match the synthetic fixture")
        expect_status("Unsigned private playback", http("GET", base + f"/media/{family_id}/{filename}"), (401,))
        stage = "immediate playback unassignment"
        save(parent_token, [{"path": video_path, "data": {"recipientIds": [], "recipients": [], "contentGeneration": 0}, "merge": True}])
        expect_status("Old URL after unassignment", http("GET", signed_child, headers={"Range": "bytes=0-63"}), (403,))
        save(parent_token, [{"path": video_path, "data": {"recipientIds": [child_id], "recipients": [child_public], "contentGeneration": 0}, "merge": True}])
        stage = "immediate playback suspension"
        suspension = expect_json("Suspend child", api("PUT", f"/api/families/{family_id}/children/{child_id}/suspension", {"suspended": True}, parent_token))
        if suspension.get("suspended") is not True:
            raise SmokeFailure("Child suspension was not acknowledged")
        expect_status("Old URL after suspension", http("GET", signed_child, headers={"Range": "bytes=0-63"}), (403,))
        expect_status("Old session after suspension", api("GET", "/api/session", token=child_token), (401,))
        expect_json("Restore child", api("PUT", f"/api/families/{family_id}/children/{child_id}/suspension", {"suspended": False}, parent_token))
        child_token = child_login(pin)
        stage = "PIN rotation and old credential revocation"
        signed_before_rotation = signed_media(child_token, reference, video_id)
        previous_token = child_token
        rotated = expect_json("Rotate child PIN", api("POST", f"/api/families/{family_id}/children/{child_id}/pin", {}, parent_token))
        new_pin = rotated.get("pin")
        if not isinstance(new_pin, str) or not re.fullmatch(r"\d{6}", new_pin) or new_pin == pin:
            raise SmokeFailure("PIN rotation did not issue a new credential")
        expect_status("Rotated PIN rejects old login", api("POST", "/api/child-sessions", {"firstName": child_name, "pin": pin}), (401,))
        expect_status("Rotated PIN rejects old session", api("GET", "/api/session", token=previous_token), (401,))
        expect_status("Rotated PIN rejects old signed URL", http("GET", signed_before_rotation, headers={"Range": "bytes=0-63"}), (403,))
        child_token = child_login(new_pin)
        success("private ranges and existing links obey unassignment, suspension and PIN rotation")

        stage = "family reset and stale-save generation fence"
        reset = expect_json("Reset disposable family content", api("DELETE", f"/api/families/{family_id}/content", {
            "confirmation": "RESET", "requestId": str(uuid.uuid4()),
        }, parent_token))
        if reset.get("reset") is not True or type(reset.get("contentGeneration")) is not int or reset["contentGeneration"] < 1:
            raise SmokeFailure("Family reset did not advance its content generation")
        stale = {"mutationId": uuid.uuid4().hex, "operations": [{"path": video_path, "data": video, "merge": True}]}
        expect_status("Stale save after reset", api("POST", f"/api/families/{family_id}/data", stale, parent_token), (409,))
        expect_status("Stale playback refresh after reset", api("POST", "/api/haevn/media-url", {
            "media_reference": reference, "video_id": video_id, "contentGeneration": 0,
        }, parent_token), (409,))
        fixture = local_media.safe_path(media_root, family_id, filename)
        if fixture.exists() or Path(str(fixture) + ".json").exists():
            raise SmokeFailure("Family reset left the synthetic media or sidecar behind")
        after_reset = state(parent_token)
        if any(path in after_reset["documents"] for path in [video_path, note_path, wish_path]):
            raise SmokeFailure("Family reset left synthetic content behind")
        expect_status("Old parent playback after reset", http("GET", signed_parent, headers={"Range": "bytes=0-63"}), (404, 409))
        success("family reset deletes private media and rejects stale saves and playback refreshes")
    except Exception as error:
        failure = str(error) if isinstance(error, SmokeFailure) else type(error).__name__
    finally:
        if identity_verified:
            try:
                # A bootstrap failure can leave only the new auth account. One
                # retry may complete its deterministic family so the normal owner
                # deletion endpoint can clean it; it cannot target another user.
                if not family_id:
                    family_id = f"family_{parent_uid}"
                owned = api("GET", f"/api/families/{family_id}/state", token=parent_token)
                if owned[0] in (403, 404):
                    recreated = expect_json("Cleanup bootstrap", api("POST", "/api/families/bootstrap", {"displayName": parent_name}, parent_token), (201,))
                    if recreated.get("family", {}).get("id") != family_id:
                        raise SmokeFailure("Cleanup bootstrap returned an unexpected family")
                verify_owned_family()
                deleted = expect_json("Delete disposable account", api("DELETE", f"/api/families/{family_id}/account", {"confirmation": "DELETE"}, parent_token))
                if deleted.get("deleted") is not True:
                    raise SmokeFailure("Disposable account deletion was not acknowledged")
                for token in parent_tokens + child_tokens:
                    expect_status("Deleted account session", api("GET", "/api/auth/session", token=token), (401,))
                success("disposable family, accounts and active sessions removed through the application API")
            except Exception as error:
                cleanup_errors.append(f"disposable account cleanup: {type(error).__name__}")
        elif registration_attempted:
            cleanup_errors.append("registration identity could not be verified; cleanup was not authorized")
        if family_id and identity_verified and fixture_generation:
            try:
                # Remove only this exact immutable test object, never newer data.
                local_media.delete_generation(media_root, family_id, filename, fixture_generation)
                with suppress(FileNotFoundError, OSError):
                    (media_root / family_id).rmdir()
            except Exception as error:
                cleanup_errors.append(f"synthetic fixture cleanup: {type(error).__name__}")

    result = {"ok": failure is None and not cleanup_errors, "checks": checks, "cleanupComplete": not cleanup_errors}
    if failure:
        result.update({"failure": failure, "failureStage": stage})
    if cleanup_errors:
        result.update({"cleanupErrors": cleanup_errors, "disposableEmail": email})
        if parent_uid:
            result["disposableParentUid"] = parent_uid
        if family_id:
            result["disposableFamilyId"] = family_id
    print(json.dumps(result), flush=True)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-base", required=True)
    parser.add_argument("--media-root", default=os.getenv("MEDIA_LOCAL_DIR", "/data/media"))
    try:
        sys.exit(run(parser.parse_args()))
    except Exception as error:
        print(json.dumps({"ok": False, "failure": str(error) if isinstance(error, SmokeFailure) else type(error).__name__,
                          "failureStage": "configuration", "cleanupComplete": True}), flush=True)
        sys.exit(1)
