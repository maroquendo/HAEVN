#!/usr/bin/env python3
"""Opt-in live Hostinger smoke test using only a newly created disposable family.

Run inside the media container, where ffmpeg and the persistent media mount exist:
  python /app/smoke_hostinger.py --api-base https://api.gotohaevn.com \
    --project-id PROJECT --web-api-key PUBLIC_FIREBASE_WEB_API_KEY

Uses standard GOOGLE_APPLICATION_CREDENTIALS. Never prints credentials, PINs,
ID tokens or signed playback URLs. No provider downloads, subscriptions, email,
push registration, or existing family mutations. Cleanup is exact and bounded.
"""

import argparse
from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote, urlparse
from urllib.request import Request, urlopen
import uuid

import firebase_admin
from firebase_admin import auth, firestore

import local_media


class SmokeFailure(RuntimeError):
    pass


def http(method, url, body=None, token=None, headers=None):
    request_headers = {"Content-Type": "application/json", **(headers or {})}
    if token:
        request_headers["Authorization"] = f"Bearer {token}"
    payload = json.dumps(body).encode() if body is not None else None
    try:
        with urlopen(Request(url, data=payload, headers=request_headers, method=method), timeout=45) as response:
            return response.status, response.read(1024 * 1024), response.headers
    except HTTPError as error:
        return error.code, error.read(8192), error.headers


def expect_json(label, result, statuses=(200,)):
    status, raw, _headers = result
    if status not in statuses:
        raise SmokeFailure(f"{label}: unexpected HTTP {status}")
    try:
        parsed = json.loads(raw)
    except ValueError as error:
        raise SmokeFailure(f"{label}: invalid JSON response") from error
    if not isinstance(parsed, dict):
        raise SmokeFailure(f"{label}: expected a JSON object")
    return parsed


def expect_no_content(label, result):
    status, raw, _headers = result
    if status != 204 or raw:
        raise SmokeFailure(f"{label}: expected empty HTTP 204, received HTTP {status}")


def expect_session(label, result, family_id, role):
    session = expect_json(label, result).get("session")
    if not isinstance(session, dict) or session.get("familyId") != family_id or session.get("role") != role:
        raise SmokeFailure(f"{label}: expected the disposable family's active {role} session")


def token_exchange(custom_token, web_api_key):
    if isinstance(custom_token, bytes):
        custom_token = custom_token.decode()
    result = expect_json("Firebase token exchange", http("POST",
        f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key={quote(web_api_key, safe='')}",
        {"token": custom_token, "returnSecureToken": True}))
    id_token = result.get("idToken")
    if not isinstance(id_token, str) or not id_token:
        raise SmokeFailure("Firebase token exchange: response has no ID token")
    # signInWithCustomToken need not return localId. Read the identity from the
    # signed ID token and validate its issuer, audience, expiry and signature.
    decoded = auth.verify_id_token(id_token)
    uid = decoded.get("uid")
    if not isinstance(uid, str) or not uid:
        raise SmokeFailure("Firebase token exchange: verified token has no UID")
    return id_token, uid


def bounded_family_cleanup(database, family_id, parent_uid, child_ids):
    expected = f"family_{parent_uid}"
    if family_id != expected or not parent_uid.startswith("haevn_smoke_"):
        raise SmokeFailure("Refusing cleanup outside the disposable family")
    family = database.document(f"families/{family_id}")
    snapshot = family.get()
    if snapshot.exists and snapshot.to_dict().get("ownerId") != parent_uid:
        raise SmokeFailure("Disposable family ownership changed; cleanup refused")
    discovered_auth_ids = []
    discovered_child_ids = set(child_ids)
    for member in family.collection("members").limit(26).stream():
        data = member.to_dict()
        if data.get("role") == "child":
            if not re.fullmatch(r"child_[a-f0-9-]{36}", member.id):
                raise SmokeFailure("Unexpected child in disposable cleanup")
            discovered_child_ids.add(member.id)
            expected_auth_uid = f"child_{member.id}"
            if data.get("authUid", expected_auth_uid) != expected_auth_uid:
                raise SmokeFailure("Unexpected child identity in disposable cleanup")
            discovered_auth_ids.append(expected_auth_uid)
    if len(discovered_child_ids) > 20:
        raise SmokeFailure("Disposable child cleanup exceeded its bounded scope")
    for child_id in discovered_child_ids:
        credential = family.collection("privateCredentials").document(child_id).get()
        if credential.exists:
            lookup = credential.to_dict().get("lookup", "")
            if not re.fullmatch(r"[a-f0-9]{64}", lookup):
                raise SmokeFailure("Unexpected disposable child credential identifier")
            reference = database.document(f"childCredentials/{lookup}")
            saved = reference.get()
            if saved.exists and saved.to_dict().get("familyId") == family_id and saved.to_dict().get("childId") == child_id:
                reference.delete()
    documents = []

    def collect(reference, depth=0):
        if depth > 4 or len(documents) > 150:
            raise SmokeFailure("Disposable cleanup exceeded its bounded scope")
        for collection in reference.collections():
            for child in collection.limit(151).stream():
                collect(child.reference, depth + 1)
        documents.append(reference)
        if len(documents) > 150:
            raise SmokeFailure("Disposable cleanup exceeded its bounded scope")

    collect(family)
    batch = database.batch()
    for reference in documents:
        batch.delete(reference)
    mapping = database.document(f"users/{parent_uid}")
    saved_mapping = mapping.get()
    if saved_mapping.exists:
        if saved_mapping.to_dict().get("familyId") != family_id:
            raise SmokeFailure("Disposable user mapping changed; cleanup refused")
        batch.delete(mapping)
    batch.commit()
    return discovered_auth_ids


def run(arguments):
    base = arguments.api_base.rstrip("/")
    parsed_base = urlparse(base)
    if parsed_base.scheme != "https" or not parsed_base.hostname or parsed_base.path:
        raise SmokeFailure("--api-base must be an HTTPS origin")
    media_root = Path(arguments.media_root).absolute()
    if not media_root.is_dir():
        raise SmokeFailure("The persistent media mount does not exist")
    firebase_app = firebase_admin.initialize_app(options={"projectId": arguments.project_id})
    database = firestore.client(app=firebase_app)
    run_id = uuid.uuid4().hex
    parent_uid = f"haevn_smoke_{run_id}"
    family_id = f"family_{parent_uid}"
    child_name = f"SmokeChild{run_id[:12]}"
    child_ids = []
    child_auth_ids = []
    parent_created = False
    filename = f"smoke_g0_{run_id}.mp4"
    checks = []
    cleanup_errors = []
    failure = None
    stage = "readiness checks"

    def api(method, path, body=None, token=None):
        return http(method, base + path, body, token)

    def success(name):
        checks.append(name)
        print(json.dumps({"check": name, "ok": True}), flush=True)

    try:
        expect_json("API readiness", api("GET", "/api/ready"))
        media_health = expect_json("Media readiness", api("GET", "/api/haevn/health"))
        if media_health.get("storageBackend") != "local" or media_health.get("localStorageConfigured") is not True:
            raise SmokeFailure("Media service is not ready for private local storage")
        if api("GET", "/api/session")[0] != 401:
            raise SmokeFailure("Unauthenticated API session was not rejected")
        success("readiness and unauthenticated API rejection")

        stage = "disposable identifier uniqueness"
        if database.document(f"families/{family_id}").get().exists or database.document(f"users/{parent_uid}").get().exists:
            raise SmokeFailure("Disposable identifiers already exist; refusing to reuse them")
        stage = "create disposable parent Auth user"
        auth.create_user(uid=parent_uid, email=f"smoke-{run_id}@example.invalid",
                         email_verified=True, display_name="HAEVN Disposable Smoke Parent", app=firebase_app)
        parent_created = True
        stage = "parent custom-token exchange"
        parent_token, actual_uid = token_exchange(auth.create_custom_token(parent_uid, app=firebase_app), arguments.web_api_key)
        if actual_uid != parent_uid:
            raise SmokeFailure("Unexpected disposable parent identity")
        stage = "family bootstrap"
        created = expect_json("Family creation", api("POST", "/api/families/bootstrap",
            {"displayName": "HAEVN Disposable Smoke Parent"}, parent_token), (201,))
        if created.get("family", {}).get("id") != family_id:
            raise SmokeFailure("API returned an unexpected family")
        stage = "parent session and PIN setup"
        expect_session("Parent session", api("GET", "/api/session", token=parent_token), family_id, "parent")
        expect_no_content("Set parent PIN", api("PUT", f"/api/families/{family_id}/parent-pin", {"pin": "739416"}, parent_token))
        verified_pin = expect_json("Verify parent PIN", api("POST", f"/api/families/{family_id}/parent-pin/verify", {"pin": "739416"}, parent_token))
        if verified_pin.get("valid") is not True:
            raise SmokeFailure("The newly configured parent PIN was not accepted")
        stage = "child profile creation"
        child = expect_json("Child creation", api("POST", f"/api/families/{family_id}/children",
            {"name": child_name, "relationship": "Test child"}, parent_token), (201,))
        child_id = child["user"]["id"]
        if not re.fullmatch(r"child_[a-f0-9-]{36}", child_id):
            raise SmokeFailure("API returned an unexpected disposable child identifier")
        child_ids.append(child_id)
        child_auth_ids.append(f"child_{child_id}")
        stage = "child PIN login"
        login = expect_json("Child PIN login", api("POST", "/api/child-sessions",
            {"firstName": child_name, "pin": child["pin"]}))
        stage = "child custom-token exchange"
        child_token, child_auth_uid = token_exchange(login["customToken"], arguments.web_api_key)
        if child_auth_uid != child_auth_ids[0] or login["familyId"] != family_id:
            raise SmokeFailure("Child login returned an unexpected identity or family")
        stage = "child session and write restrictions"
        expect_session("Child session", api("GET", "/api/session", token=child_token), family_id, "child")
        if api("POST", f"/api/families/{family_id}/children", {"name": "Forbidden"}, child_token)[0] != 403:
            raise SmokeFailure("A child was allowed to create another child profile")
        success("parent bootstrap, parent PIN, child PIN and child write restrictions")

        stage = "synthetic MP4 generation and local publish"
        with local_media.reserve_job(media_root, family_id, 1024 * 1024,
                int(os.getenv("MEDIA_LOCAL_MAX_TOTAL_BYTES", str(20 * 1024**3))),
                int(os.getenv("MEDIA_LOCAL_MAX_FAMILY_BYTES", str(5 * 1024**3))),
                int(os.getenv("MEDIA_LOCAL_MIN_FREE_BYTES", str(1024**3)))):
            with tempfile.TemporaryDirectory(prefix="smoke-", dir=media_root / ".tmp") as scratch:
                staged_file = Path(scratch) / filename
                subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=12", "-t", "2",
                    "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1",
                    "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(staged_file)],
                    check=True, timeout=20, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                first_bytes = staged_file.read_bytes()[:64]
                local_media.publish(media_root, family_id, filename, staged_file, 0, 1024 * 1024)
        reference = f"{family_id}/{filename}"
        video_id = f"smoke_{run_id}"
        stage = "disposable saved-video fixture creation"
        database.document(f"families/{family_id}/videos/{video_id}").create({
            "id": video_id, "title": "Disposable synthetic playback test", "senderId": parent_uid,
            "recipientIds": [child_id], "mediaReference": reference, "contentGeneration": 0,
            # The notification trigger deliberately skips this marker; no real
            # subscription or provider operation is created by this fixture.
            "importedFrom": "subscription", "createdAt": firestore.SERVER_TIMESTAMP,
        })
        playback_body = {"media_reference": reference, "video_id": video_id, "contentGeneration": 0}
        stage = "child playback URL exchange"
        signed_child = expect_json("Child playback URL", api("POST", "/api/haevn/media-url", playback_body, child_token))["videoUrl"]
        stage = "parent playback URL exchange"
        signed_parent = expect_json("Parent playback URL", api("POST", "/api/haevn/media-url", playback_body, parent_token))["videoUrl"]
        stage = "private signed byte-range playback"
        for signed in (signed_child, signed_parent):
            parsed = urlparse(signed)
            if (parsed.scheme, parsed.netloc) != (parsed_base.scheme, parsed_base.netloc):
                raise SmokeFailure("Playback URL does not use the configured HTTPS origin")
        status, body, headers = http("GET", signed_child, headers={"Range": "bytes=0-63"})
        if status != 206 or body != first_bytes or headers.get("Cache-Control") != "private, no-store":
            raise SmokeFailure("Signed byte-range playback did not match the private fixture")
        if http("GET", base + f"/media/{family_id}/{filename}")[0] != 401:
            raise SmokeFailure("Unsigned private video access was not rejected")
        success("private media reference, signed URL and byte-range playback")

        stage = "revoke playback by unassignment"
        database.document(f"families/{family_id}/videos/{video_id}").update({"recipientIds": []})
        if http("GET", signed_child, headers={"Range": "bytes=0-63"})[0] != 403:
            raise SmokeFailure("A previously signed URL bypassed video unassignment")
        database.document(f"families/{family_id}/videos/{video_id}").update({"recipientIds": [child_id]})
        stage = "revoke playback by child suspension"
        suspended = expect_json("Child suspension", api("PUT", f"/api/families/{family_id}/children/{child_id}/suspension",
            {"suspended": True}, parent_token))
        if suspended.get("suspended") is not True:
            raise SmokeFailure("Child suspension was not acknowledged")
        if http("GET", signed_child, headers={"Range": "bytes=0-63"})[0] != 403:
            raise SmokeFailure("A previously signed URL bypassed child suspension")
        success("existing playback URLs revoked after unassignment and suspension")

        # Keep the fixture file present during a generation change to prove
        # authorization blocks old URLs independently of media deletion.
        stage = "revoke playback by content generation"
        database.document(f"families/{family_id}").update({"contentGeneration": 1})
        if http("GET", signed_parent, headers={"Range": "bytes=0-63"})[0] != 409:
            raise SmokeFailure("A previously signed URL bypassed the content-generation fence")
        stage = "API family content reset"
        reset = expect_json("Family reset", api("DELETE", f"/api/families/{family_id}/content",
            {"confirmation": "RESET", "requestId": str(uuid.uuid4())}, parent_token))
        if reset.get("reset") is not True:
            raise SmokeFailure("Family reset was not acknowledged")
        if (media_root / family_id / filename).exists() or (media_root / family_id / (filename + ".json")).exists():
            raise SmokeFailure("Family reset did not remove the old local media and metadata")
        if database.document(f"families/{family_id}/videos/{video_id}").get().exists:
            raise SmokeFailure("Family reset did not remove the disposable saved video")
        success("generation fence and API reset remove old private media")
    except Exception as error:
        # Do not print provider exception strings: they can include request URLs.
        failure = str(error) if isinstance(error, SmokeFailure) else type(error).__name__
    finally:
        if parent_created:
            try:
                child_auth_ids.extend(bounded_family_cleanup(database, family_id, parent_uid, child_ids))
            except Exception as error:
                cleanup_errors.append(f"family cleanup: {type(error).__name__}")
            for uid in set(child_auth_ids + [parent_uid]):
                try:
                    auth.delete_user(uid, app=firebase_app)
                except auth.UserNotFoundError:
                    pass
                except Exception as error:
                    cleanup_errors.append(f"disposable auth cleanup: {type(error).__name__}")
            try:
                path = local_media.safe_path(media_root, family_id, filename)
                path.unlink(missing_ok=True)
                Path(str(path) + ".json").unlink(missing_ok=True)
                with suppress(FileNotFoundError, OSError):
                    path.parent.rmdir()  # Empty-directory removal only.
            except Exception as error:
                cleanup_errors.append(f"fixture cleanup: {type(error).__name__}")
            # This name-scoped rate record belongs only to our random test name.
            # Shared IP rate counters retain their normal TTL and are untouched.
            name_key = hashlib.sha256(f"child-login\0name\0{child_name.lower()}".encode()).hexdigest()
            try:
                database.document(f"authRateLimits/{name_key}").delete()
            except Exception as error:
                cleanup_errors.append(f"test-name rate cleanup: {type(error).__name__}")
        firebase_admin.delete_app(firebase_app)
    result = {"ok": failure is None and not cleanup_errors, "checks": checks,
              "cleanupComplete": not cleanup_errors}
    if failure:
        result["failure"] = failure
        result["failureStage"] = stage
    if cleanup_errors:
        result["cleanupErrors"] = cleanup_errors
        result["disposableFamilyId"] = family_id
        result["disposableParentUid"] = parent_uid
    print(json.dumps(result), flush=True)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-base", required=True)
    parser.add_argument("--project-id", required=True)
    parser.add_argument("--web-api-key", required=True)
    parser.add_argument("--media-root", default=os.getenv("MEDIA_LOCAL_DIR", "/data/media"))
    sys.exit(run(parser.parse_args()))
