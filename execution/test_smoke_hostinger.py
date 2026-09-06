"""Offline smoke-script contract tests; no Firebase or other network calls."""

import json
from contextlib import ExitStack, redirect_stdout
import io
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlparse

try:
    import firebase_admin  # noqa: F401
except ImportError:
    # The smoke runner requires Firebase in production. Its small response
    # contract tests also run in the helper-only local test environment.
    fake_admin = types.ModuleType("firebase_admin")
    fake_admin.auth = types.SimpleNamespace(verify_id_token=Mock())
    fake_admin.firestore = types.SimpleNamespace()
    with patch.dict(sys.modules, {"firebase_admin": fake_admin}):
        import smoke_hostinger as smoke
else:
    import smoke_hostinger as smoke


class TokenExchangeTests(unittest.TestCase):
    def test_custom_token_response_without_local_id_uses_verified_identity(self):
        response = {"idToken": "test-id-token", "refreshToken": "test-refresh-token",
                    "expiresIn": "3600", "isNewUser": True}
        with patch.object(smoke, "http", return_value=(200, json.dumps(response).encode(), {})), patch.object(
            smoke.auth, "verify_id_token", return_value={"uid": "test-parent"}
        ) as verify:
            token, uid = smoke.token_exchange(b"test-custom-token", "public-test-key")
        self.assertEqual((token, uid), ("test-id-token", "test-parent"))
        verify.assert_called_once_with("test-id-token")

    def test_unverified_response_local_id_is_not_used(self):
        response = {"idToken": "test-id-token", "localId": "wrong-identity"}
        with patch.object(smoke, "http", return_value=(200, json.dumps(response).encode(), {})), patch.object(
            smoke.auth, "verify_id_token", return_value={"uid": "verified-parent"}
        ):
            self.assertEqual(smoke.token_exchange("custom", "key")[1], "verified-parent")

    def test_missing_token_error_does_not_disclose_other_fields(self):
        with patch.object(smoke, "http", return_value=(200, b'{"refreshToken":"do-not-print"}', {})):
            with self.assertRaises(smoke.SmokeFailure) as caught:
                smoke.token_exchange("custom", "key")
        self.assertNotIn("do-not-print", str(caught.exception))

    def test_non_object_response_is_rejected_without_disclosure(self):
        with self.assertRaises(smoke.SmokeFailure) as caught:
            smoke.expect_json("API response", (200, b'["do-not-print"]', {}))
        self.assertNotIn("do-not-print", str(caught.exception))

    def test_pin_setup_accepts_exact_empty_204(self):
        smoke.expect_no_content("PIN setup", (204, b"", {}))
        for status, body in ((200, b"{}"), (204, b"unexpected"), (403, b"secret")):
            with self.assertRaises(smoke.SmokeFailure):
                smoke.expect_no_content("PIN setup", (status, body, {}))


class FullOfflineFlowTests(unittest.TestCase):
    """Model the checked-in API handlers while intercepting all external calls."""

    def exercise(self, valid_pin=True, ffmpeg_failure=False):
        records = {}
        state = {"parent": "", "family": "", "suspended": False}
        child_id = "child_12345678-1234-1234-1234-123456789abc"

        class Document:
            def __init__(self, path):
                self.path = path
            def get(self):
                return types.SimpleNamespace(exists=self.path in records,
                    to_dict=lambda: dict(records.get(self.path, {})))
            def create(self, value):
                if self.path in records:
                    raise AssertionError("Fixture already exists")
                records[self.path] = dict(value)
            def update(self, value):
                records[self.path].update(value)

        def json_response(value, status=200):
            return status, json.dumps(value).encode(), {}

        with ExitStack() as stack:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
            def fake_http(method, url, body=None, token=None, headers=None):
                parsed = urlparse(url)
                path = parsed.path
                family = state["family"]
                if path == "/api/ready":
                    return json_response({"ok": True})
                if path == "/api/haevn/health":
                    return json_response({"storageBackend": "local", "localStorageConfigured": True})
                if path == "/api/session":
                    if token is None:
                        return json_response({"error": "auth_required"}, 401)
                    return json_response({"session": {"familyId": family,
                        "role": "parent" if token == "parent-token" else "child"}})
                if path == "/api/families/bootstrap":
                    family = f'family_{state["parent"]}'
                    state["family"] = family
                    records[f"families/{family}"] = {"ownerId": state["parent"], "contentGeneration": 0}
                    return json_response({"family": {"id": family}}, 201)
                if path.endswith("/parent-pin"):
                    self.assertEqual(method, "PUT")
                    return 204, b"", {}
                if path.endswith("/parent-pin/verify"):
                    return json_response({"valid": valid_pin})
                if path.endswith("/children"):
                    if token == "child-token":
                        return json_response({"error": "parent_required"}, 403)
                    return json_response({"user": {"id": child_id}, "pin": "123456"}, 201)
                if path == "/api/child-sessions":
                    return json_response({"customToken": "child-custom", "familyId": family,
                                          "user": {"id": child_id}})
                if path == "/api/haevn/media-url":
                    actor = "parent" if token == "parent-token" else "child"
                    return json_response({"videoUrl": f'https://media.test/media/{body["media_reference"]}?actor={actor}'})
                if path.startswith("/media/"):
                    if not parsed.query:
                        return json_response({"error": "auth_required"}, 401)
                    actor = parse_qs(parsed.query)["actor"][0]
                    video = next(value for key, value in records.items() if "/videos/" in key)
                    if records[f"families/{family}"]["contentGeneration"] != 0:
                        return json_response({"error": "content_changed"}, 409)
                    if actor == "child" and (state["suspended"] or not video["recipientIds"]):
                        return json_response({"error": "forbidden"}, 403)
                    fixture = root / video["mediaReference"]
                    return 206, fixture.read_bytes()[:64], {"Cache-Control": "private, no-store"}
                if path.endswith("/suspension"):
                    self.assertEqual(method, "PUT")
                    state["suspended"] = body["suspended"]
                    return json_response({"suspended": body["suspended"]})
                if path.endswith("/content"):
                    self.assertEqual(method, "DELETE")
                    for key, value in list(records.items()):
                        if "/videos/" in key:
                            fixture = root / value["mediaReference"]
                            fixture.unlink()
                            Path(str(fixture) + ".json").unlink()
                            del records[key]
                    return json_response({"reset": True, "contentGeneration": 2})
                raise AssertionError("An unexpected HTTP endpoint was exercised")

            def fake_create_user(**kwargs):
                state["parent"] = kwargs["uid"]

            def fake_token_exchange(custom_token, _key):
                if custom_token == "child-custom":
                    return "child-token", f"child_{child_id}"
                return "parent-token", state["parent"]

            def fake_ffmpeg(command, **_kwargs):
                if ffmpeg_failure:
                    raise RuntimeError("Do not expose this process detail")
                Path(command[-1]).write_bytes(b"fake-mp4" * 2000)

            def fake_cleanup(*_args):
                records.clear()
                return []

            database = types.SimpleNamespace(document=lambda path: Document(path))
            for owner, name, value in (
                (smoke.firebase_admin, "initialize_app", Mock(return_value=object())),
                (smoke.firebase_admin, "delete_app", Mock()),
                (smoke.firestore, "client", Mock(return_value=database)),
                (smoke.firestore, "SERVER_TIMESTAMP", "timestamp"),
                (smoke.auth, "create_user", fake_create_user),
                (smoke.auth, "create_custom_token", Mock(return_value="parent-custom")),
                (smoke.auth, "delete_user", Mock()),
                (smoke, "http", fake_http),
                (smoke, "token_exchange", fake_token_exchange),
                (smoke, "bounded_family_cleanup", fake_cleanup),
                (smoke.subprocess, "run", fake_ffmpeg),
            ):
                stack.enter_context(patch.object(owner, name, value, create=True))
            # Cleanup of the isolated test-name rate record is also local.
            Document.delete = lambda document: records.pop(document.path, None)
            stack.enter_context(patch.dict(smoke.os.environ, {"MEDIA_LOCAL_MIN_FREE_BYTES": "1"}))
            output = io.StringIO()
            with redirect_stdout(output):
                code = smoke.run(types.SimpleNamespace(api_base="https://media.test",
                    project_id="test-project", web_api_key="public-test-key", media_root=str(root)))
            return code, json.loads(output.getvalue().strip().splitlines()[-1])

    def test_every_exercised_api_response_matches_successful_full_flow(self):
        code, result = self.exercise()
        self.assertEqual(code, 0, result)
        self.assertTrue(result["cleanupComplete"])
        self.assertEqual(len(result["checks"]), 5)

    def test_200_pin_verification_must_contain_valid_true(self):
        code, result = self.exercise(valid_pin=False)
        self.assertEqual(code, 1)
        self.assertEqual(result["failureStage"], "parent session and PIN setup")
        self.assertTrue(result["cleanupComplete"])

    def test_fixture_failure_reports_safe_stage_without_filesystem_path(self):
        code, result = self.exercise(ffmpeg_failure=True)
        self.assertEqual(code, 1)
        self.assertEqual(result["failureStage"], "synthetic MP4 generation and local publish")
        self.assertEqual(result["failure"], "RuntimeError")
        self.assertTrue(result["cleanupComplete"])


if __name__ == "__main__":
    unittest.main()
