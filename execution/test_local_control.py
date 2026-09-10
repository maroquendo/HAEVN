"""Local identity and database outages cannot bypass private media controls."""

import asyncio
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
from threading import Thread
import unittest
from unittest.mock import Mock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

os.environ.setdefault("MEDIA_AUTH_REQUIRED", "false")
import local_media
from local_control import LocalControlError, LocalMediaControlClient
import server


SECRET = "test-internal-service-secret-32-bytes"


class LocalTransportTests(unittest.TestCase):
    def test_rejects_external_or_credential_bearing_control_addresses(self):
        for address in ["http://external.example/internal/media", "http://8.8.8.8/internal/media",
                        "http://user:pass@api:8080/internal/media", "http://api/internal/media?target=other",
                        "http://api/arbitrary", "https://api/internal/media"]:
            with self.subTest(address=address), self.assertRaises(ValueError):
                LocalMediaControlClient(address, SECRET)

    def test_transport_never_follows_redirect_with_service_secret(self):
        paths = []
        class RedirectHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                paths.append(self.path)
                self.send_response(307)
                self.send_header("Location", "/secret-recipient")
                self.end_headers()
            def do_GET(self):
                paths.append(self.path)
                self.send_response(200)
                self.end_headers()
            def log_message(self, *_args):
                pass
        instance = ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
        worker = Thread(target=instance.serve_forever, daemon=True)
        worker.start()
        try:
            client = LocalMediaControlClient(f"http://127.0.0.1:{instance.server_port}/internal/media", SECRET)
            with self.assertRaises(LocalControlError) as error:
                client.call("verify-session", {"token": "private-user-token"})
            self.assertEqual(error.exception.status, 503)
            self.assertEqual(paths, ["/internal/media/verify-session"])
        finally:
            instance.shutdown()
            instance.server_close()
            worker.join(timeout=2)

    def test_quota_status_and_retry_are_preserved_without_leaking_body(self):
        class QuotaHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"retryAfterSeconds": 93, "private": "never-log-this"}).encode())
            def log_message(self, *_args):
                pass
        instance = ThreadingHTTPServer(("127.0.0.1", 0), QuotaHandler)
        worker = Thread(target=instance.serve_forever, daemon=True)
        worker.start()
        try:
            client = LocalMediaControlClient(f"http://127.0.0.1:{instance.server_port}/internal/media", SECRET)
            with self.assertRaises(LocalControlError) as error:
                client.call("consume-quota", {})
            self.assertEqual((error.exception.status, error.exception.retry_after_seconds), (429, 93))
            self.assertNotIn("never-log-this", str(error.exception))
        finally:
            instance.shutdown()
            instance.server_close()
            worker.join(timeout=2)


class LocalAuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        for name, value in {
            "AUTH_BACKEND": "local", "AUTH_REQUIRED": True, "REQUIRE_APP_CHECK": False,
            "MEDIA_INTERNAL_API_SECRET": SECRET, "MEDIA_INTERNAL_API_URL": "http://api:8080/internal/media",
            "STORAGE_BACKEND": "local", "STORAGE_BUCKET": "", "MEDIA_DIR": self.root,
            "MEDIA_SIGNING_SECRET": b"test-local-signing-secret-32-bytes", "MAX_FILE_BYTES": 30_000,
            "LOCAL_TOTAL_BYTES": 2_000_000, "LOCAL_FAMILY_BYTES": 100_000,
            "firebase_admin": None, "firebase_auth": None, "firebase_firestore": None,
        }.items():
            self.stack.enter_context(patch.object(server, name, value))
        self.parent = server.Principal("parent-1", "parent@example.com", {"role": "parent"})
        self.child = server.Principal("child-auth-1", None, {
            "role": "child", "childId": "child-1", "familyId": "family_123", "credentialVersion": 2,
        })
        staged = self.root / "staged.mp4"
        staged.write_bytes(b"v" * 12_000)
        self.metadata = local_media.publish(self.root, "family_123", "video_g2_unique.mp4", staged, 2, 30_000)
        self.actions = []
        self.denied = {}
        self.control = self.stack.enter_context(patch.object(LocalMediaControlClient, "call", side_effect=self.dispatch))
        self.client = TestClient(server.app)
        self.addCleanup(server.app.dependency_overrides.clear)

    def dispatch(self, action, payload):
        self.actions.append((action, payload))
        if action in self.denied:
            raise self.denied[action]
        return {
            "verify-session": {"principal": server._principal_payload(self.parent)},
            "family": {"familyId": "family_123"}, "content-state": {"contentGeneration": 2},
            "video-access": {"allowed": True}, "consume-quota": {"consumed": True}, "health": {"ready": True},
        }[action]

    def signed_url(self):
        request = Request({"type": "http", "scheme": "https", "server": ("media.test", 443),
                           "path": "/api/haevn/media-url", "headers": [], "query_string": b""})
        return server._signed_local_url(request, "family_123", "video_g2_unique.mp4", principal=self.child,
            content_generation=2, object_generation=self.metadata["generation"], video_id="saved_video_1")[0]

    def test_session_verification_works_without_any_firebase_libraries(self):
        request = Request({"type": "http", "headers": [(b"authorization", b"Bearer local-session") ]})
        principal = asyncio.run(server.require_principal(request))
        self.assertEqual(principal, self.parent)
        self.assertEqual(self.actions, [("verify-session", {"token": "local-session"})])

    def test_bad_session_is_401_and_control_outage_is_503(self):
        request = Request({"type": "http", "headers": [(b"authorization", b"Bearer local-session")]})
        for upstream, expected in [(401, 401), (403, 401), (503, 503)]:
            self.denied["verify-session"] = LocalControlError(upstream)
            with self.subTest(upstream=upstream), self.assertRaises(HTTPException) as error:
                asyncio.run(server.require_principal(request))
            self.assertEqual(error.exception.status_code, expected)

    def test_unsigned_playback_does_not_call_private_api_or_allow_anonymous_access(self):
        response = self.client.get("/media/family_123/video_g2_unique.mp4")
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.actions, [])

    def test_each_signed_range_checks_fresh_membership_generation_and_assignment(self):
        url = self.signed_url()
        for _ in range(2):
            response = self.client.get(url, headers={"Range": "bytes=100-199"})
            self.assertEqual(response.status_code, 206)
            self.assertEqual(response.content, b"v" * 100)
        self.assertEqual([action for action, _ in self.actions], ["family", "content-state", "video-access"] * 2)
        self.assertEqual(self.actions[0][1]["principal"]["claims"]["credentialVersion"], 2)
        self.assertEqual(self.actions[2][1]["mediaReference"], "family_123/video_g2_unique.mp4")

    def test_existing_signed_url_is_revoked_after_suspension_unassignment_or_reset(self):
        url = self.signed_url()
        for operation, upstream in [("family", 403), ("video-access", 403),
                                    ("content-state", 409), ("video-access", 409)]:
            self.denied.clear()
            self.denied[operation] = LocalControlError(upstream)
            with self.subTest(operation=operation, status=upstream):
                self.assertEqual(self.client.get(url).status_code, upstream)

    def test_authorization_outage_fails_closed_before_streaming(self):
        for operation in ["family", "content-state", "video-access"]:
            self.denied.clear()
            self.denied[operation] = LocalControlError(503)
            with self.subTest(operation=operation):
                response = self.client.get(self.signed_url())
                self.assertEqual(response.status_code, 503)
                self.assertNotIn(b"v" * 100, response.content)

    def test_atomic_quota_denial_and_outage_never_fall_back_to_memory(self):
        for status in [429, 503]:
            self.denied["consume-quota"] = LocalControlError(status, 93)
            with self.subTest(status=status), self.assertRaises(HTTPException) as error:
                asyncio.run(server.consume_media_quota(self.parent, "family_123", "download"))
            self.assertEqual(error.exception.status_code, status)
            if status == 429:
                self.assertEqual(error.exception.headers["Retry-After"], "93")

    def test_health_requires_live_database_authorization_and_no_google(self):
        with patch.object(server.shutil, "which", return_value="processor"):
            response = self.client.get("/api/haevn/health")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["authenticationBackend"], "local")
            self.assertTrue(response.json()["localAuthorizationReady"])
            self.assertFalse(response.json()["firebaseFirestoreAvailable"])
            self.denied["health"] = LocalControlError(503)
            self.assertEqual(self.client.get("/api/haevn/health").status_code, 503)


if __name__ == "__main__":
    unittest.main()
