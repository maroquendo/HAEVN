"""Offline contract checks for the opt-in smoke runner and bounded cleanup."""

from contextlib import ExitStack, redirect_stdout
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

import smoke_local as smoke


class LocalSmokeTests(unittest.TestCase):
    def exercise(self, *, ffmpeg_failure=False, false_save=False, wrong_identity=False, failed_cleanup=False):
        records = {}
        calls = []
        info = {"uid": "12345678-1234-1234-1234-123456789abc", "child": "child_12345678-1234-1234-1234-123456789abc",
                "version": 1, "pin": "123456", "deleted": False, "generation": 0, "parent_sessions": 0,
                "child_sessions": {}, "exchanges": {}, "suspended": False}
        family = f'family_{info["uid"]}'
        family_path = f"families/{family}"

        def reply(value, status=200):
            return status, json.dumps(value).encode(), {}

        with ExitStack() as stack:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory()))

            def auth_response():
                info["parent_sessions"] += 1
                return reply({"token": f'parent-token-{info["parent_sessions"]}',
                    "user": {"id": info["uid"], "email": info["email"]}})

            def allowed(token):
                if info["deleted"]:
                    return False
                if token and token.startswith("parent-token-"):
                    return True
                return token in info["child_sessions"] and not info["suspended"] and info["child_sessions"][token] == info["version"]

            def fake_http(method, url, body=None, token=None, headers=None):
                parsed = urlparse(url)
                path = parsed.path
                calls.append((method, path, body))
                if path == "/api/ready":
                    return reply({"ok": True})
                if path == "/api/haevn/health":
                    return reply({"storageBackend": "local", "authenticationBackend": "local",
                        "localAuthorizationReady": True, "localStorageConfigured": True})
                if path == "/api/auth/register":
                    info["email"], info["password"] = body["email"], body["password"]
                    return auth_response()
                if path == "/api/auth/login":
                    self.assertEqual((body["email"], body["password"]), (info["email"], info["password"]))
                    return auth_response()
                if path == "/api/auth/session":
                    if not allowed(token):
                        return reply({"error": "auth_required"}, 401)
                    return reply({"user": {"uid": "existing-real-owner" if wrong_identity else info["uid"], "email": info["email"]}})
                if path == "/api/session":
                    if not allowed(token):
                        return reply({"error": "auth_required"}, 401)
                    return reply({"session": {"familyId": family,
                        "role": "parent" if token.startswith("parent-token-") else "child"}})
                if path == "/api/families/bootstrap":
                    records[family_path] = {"ownerId": info["uid"], "contentGeneration": 0}
                    return reply({"family": {"id": family}}, 201)
                if path == f"/api/families/{family}/state":
                    if not allowed(token):
                        return reply({"error": "auth_required"}, 401)
                    documents = dict(records)
                    if token in info["child_sessions"]:
                        documents = {key: value for key, value in documents.items() if key != family_path and "/videoNotes/" not in key}
                    return reply({"documents": documents, "contentGeneration": info["generation"]})
                if path.endswith("/parent-pin"):
                    info["parent_pin"] = body["pin"]
                    return 204, b"", {}
                if path.endswith("/parent-pin/verify"):
                    return reply({"valid": body["pin"] == info["parent_pin"]})
                if path.endswith("/children"):
                    if token in info["child_sessions"]:
                        return reply({"error": "parent_required"}, 403)
                    info["child_name"] = body["name"]
                    return reply({"pin": info["pin"], "user": {"id": info["child"], "name": body["name"], "joinPin": info["pin"]}}, 201)
                if path == "/api/child-sessions":
                    if body["firstName"] != info["child_name"] or body["pin"] != info["pin"] or info["suspended"]:
                        return reply({"error": "invalid_credentials"}, 401)
                    exchange = str(len(info["child_sessions"]) + 1).zfill(43)
                    info["exchanges"][exchange] = info["version"]
                    return reply({"customToken": exchange, "familyId": family, "user": {"id": info["child"]}})
                if path == "/api/auth/child-exchange":
                    version = info["exchanges"].pop(body["token"], None)
                    if version is None:
                        return reply({"error": "invalid_child_exchange"}, 401)
                    child_token = f'child-token-{len(info["child_sessions"]) + 1}'
                    info["child_sessions"][child_token] = version
                    return reply({"token": child_token, "user": {"uid": f'child_{info["child"]}', "email": None}})
                if path.endswith("/data"):
                    if false_save:
                        return reply({"saved": False, "mutationId": body["mutationId"]})
                    for operation in body["operations"]:
                        if operation["data"].get("contentGeneration", 0) != info["generation"]:
                            return reply({"error": "stale_generation"}, 409)
                    for operation in body["operations"]:
                        self.assertNotIn("joinPin", json.dumps(operation["data"]))
                        records[operation["path"]] = {**records.get(operation["path"], {}), **operation["data"]}
                    return reply({"saved": True, "mutationId": body["mutationId"]})
                if path == "/api/haevn/media-url":
                    if body["contentGeneration"] != info["generation"]:
                        return reply({"error": "stale_generation"}, 409)
                    actor = "parent" if token.startswith("parent-token-") else "child"
                    return reply({"videoUrl": f'https://media.test/media/{body["media_reference"]}?actor={actor}&version={info["version"]}'})
                if path.startswith("/media/"):
                    fixture = root / path[len("/media/"):]
                    if not fixture.exists():
                        return reply({"error": "missing_media"}, 404)
                    if not parsed.query:
                        return reply({"error": "auth_required"}, 401)
                    query = parse_qs(parsed.query)
                    video = next(value for key, value in records.items() if "/videos/" in key)
                    if query["actor"][0] == "child" and (not video["recipientIds"] or info["suspended"] or int(query["version"][0]) != info["version"]):
                        return reply({"error": "playback_denied"}, 403)
                    return 206, fixture.read_bytes()[:64], {"Cache-Control": "private, no-store"}
                if path.endswith("/suspension"):
                    info["suspended"] = body["suspended"]
                    info["version"] += 1
                    return reply({"suspended": info["suspended"]})
                if path.endswith("/pin"):
                    info["pin"] = "654321"
                    info["version"] += 1
                    return reply({"pin": info["pin"], "credentialVersion": info["version"]})
                if path.endswith("/content"):
                    info["generation"] += 1
                    for key in list(records):
                        if key != family_path:
                            del records[key]
                    records[family_path]["contentGeneration"] = info["generation"]
                    for fixture in (root / family).glob("*.mp4*"):
                        fixture.unlink()
                    return reply({"reset": True, "contentGeneration": info["generation"]})
                if path.endswith("/account"):
                    self.assertEqual(path, f"/api/families/{family}/account")
                    self.assertEqual(body, {"confirmation": "DELETE"})
                    if failed_cleanup:
                        return reply({"error": "private-backend-error"}, 503)
                    info["deleted"] = True
                    records.clear()
                    for fixture in (root / family).glob("*.mp4*"):
                        fixture.unlink()
                    return reply({"deleted": True})
                raise AssertionError("The smoke runner reached an unexpected endpoint")

            def fake_ffmpeg(command, **_kwargs):
                if ffmpeg_failure:
                    raise RuntimeError("private-fixture-path-must-not-be-reported")
                Path(command[-1]).write_bytes(b"synthetic-mp4" * 2000)

            stack.enter_context(patch.object(smoke, "http", fake_http))
            stack.enter_context(patch.object(smoke.subprocess, "run", fake_ffmpeg))
            stack.enter_context(patch.dict(smoke.os.environ, {"MEDIA_LOCAL_MIN_FREE_BYTES": "1"}))
            output = io.StringIO()
            with redirect_stdout(output):
                code = smoke.run(SimpleNamespace(api_base="https://media.test", media_root=str(root)))
            rendered = output.getvalue()
            self.assertNotIn(info.get("password", "not-a-password"), rendered)
            self.assertNotIn("parent-token-", rendered)
            self.assertNotIn("child-token-", rendered)
            self.assertNotIn("https://media.test/media/", rendered)
            self.assertNotIn("private-fixture-path", rendered)
            return code, json.loads(rendered.strip().splitlines()[-1]), calls, records

    def test_full_smoke_uses_the_new_api_and_removes_disposable_data(self):
        code, result, calls, records = self.exercise()
        self.assertEqual(code, 0, result)
        self.assertTrue(result["cleanupComplete"])
        self.assertEqual(len(result["checks"]), 6)
        self.assertEqual(records, {})
        self.assertTrue(any(path.endswith("/data") for _method, path, _body in calls))
        self.assertFalse(any("identitytoolkit" in path for _method, path, _body in calls))

    def test_failing_synthetic_generation_still_deletes_only_the_owned_account(self):
        code, result, calls, records = self.exercise(ffmpeg_failure=True)
        self.assertEqual(code, 1)
        self.assertEqual(result["failureStage"], "synthetic MP4 generation and local publish")
        self.assertEqual(result["failure"], "RuntimeError")
        self.assertTrue(result["cleanupComplete"])
        self.assertEqual(sum(path.endswith("/account") for _method, path, _body in calls), 1)
        self.assertEqual(records, {})

    def test_http_200_cannot_mask_an_unsaved_mutation(self):
        code, result, _calls, records = self.exercise(false_save=True)
        self.assertEqual(code, 1)
        self.assertEqual(result["failureStage"], "child wishlist persistence")
        self.assertTrue(result["cleanupComplete"])
        self.assertEqual(records, {})

    def test_identity_mismatch_never_bootstraps_or_deletes_another_account(self):
        code, result, calls, _records = self.exercise(wrong_identity=True)
        self.assertEqual(code, 1)
        self.assertFalse(result["cleanupComplete"])
        self.assertFalse(any(path.endswith("/account") or path.endswith("/bootstrap") for _method, path, _body in calls))

    def test_failed_cleanup_is_reported_as_failure_without_secrets(self):
        code, result, _calls, _records = self.exercise(failed_cleanup=True)
        self.assertEqual(code, 1)
        self.assertFalse(result["cleanupComplete"])
        self.assertIn("disposableFamilyId", result)
        self.assertIn("disposableParentUid", result)


if __name__ == "__main__":
    unittest.main()
