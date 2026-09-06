"""Durable local storage, reset fences, and revocable signed playback."""

import asyncio
from contextlib import ExitStack
import json
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

os.environ.setdefault("MEDIA_AUTH_REQUIRED", "false")
import local_media
import server


def request():
    return Request({"type": "http", "scheme": "https", "server": ("media.test", 443),
                    "path": "/api/haevn/download", "headers": [], "query_string": b""})


class LocalStorageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.family = "family_123"

    def publish(self, filename="video_g2_unique.mp4", generation=2):
        stage = self.root / "stage.mp4"
        stage.write_bytes(b"a" * 12000)
        return local_media.publish(self.root, self.family, filename, stage, generation, 30000)

    def reserve(self, **changes):
        arguments = dict(root=self.root, family=self.family, max_file_bytes=30000,
                         total_limit=2000000, family_limit=100000, free_floor=1)
        arguments.update(changes)
        return local_media.reserve_job(**arguments)

    def test_publish_preserves_generation_size_and_immutable_identity(self):
        metadata = self.publish()
        path, saved = local_media.read_media(self.root, self.family, "video_g2_unique.mp4", 2)
        self.assertEqual(saved, metadata)
        self.assertEqual(saved["size"], path.stat().st_size)
        self.assertRegex(saved["generation"], r"^[0-9a-f]{32}$")
        self.assertIsNone(local_media.read_media(self.root, self.family, path.name, 3))

    def test_second_publish_never_overwrites_existing_media_or_metadata(self):
        first = self.publish()
        with self.assertRaises(FileExistsError):
            self.publish(generation=3)
        _, saved = local_media.read_media(self.root, self.family, "video_g2_unique.mp4")
        self.assertEqual(saved, first)

    def test_old_cleanup_does_not_delete_newer_object_generation(self):
        old = self.publish("old_g1_abc.mp4", 1)
        new = self.publish("new_g2_def.mp4", 2)
        local_media.delete_generation(self.root, self.family, "new_g2_def.mp4", old["generation"])
        self.assertIsNotNone(local_media.read_media(self.root, self.family, "new_g2_def.mp4"))
        local_media.delete_generation(self.root, self.family, "old_g1_abc.mp4", old["generation"])
        self.assertIsNone(local_media.read_media(self.root, self.family, "old_g1_abc.mp4"))
        self.assertEqual(local_media.read_media(self.root, self.family, "new_g2_def.mp4")[1], new)

    def test_missing_or_truncated_media_cannot_be_served_from_sidecar(self):
        self.publish()
        path = self.root / self.family / "video_g2_unique.mp4"
        path.write_bytes(b"truncated")
        with self.assertRaises(local_media.LocalMediaError):
            local_media.read_media(self.root, self.family, path.name)
        path.unlink()
        self.assertIsNone(local_media.read_media(self.root, self.family, path.name))

    def test_rejects_traversal_and_invalid_metadata(self):
        for family, name in [("..", "video.mp4"), ("family", "../video.mp4"),
                             ("family", "video.mp4.json"), ("family/x", "video.mp4")]:
            with self.subTest(family=family, name=name), self.assertRaises(local_media.LocalMediaError):
                local_media.safe_path(self.root, family, name)
        self.publish()
        sidecar = self.root / self.family / "video_g2_unique.mp4.json"
        metadata = json.loads(sidecar.read_text())
        metadata["contentGeneration"] = True
        sidecar.write_text(json.dumps(metadata))
        with self.assertRaises(local_media.LocalMediaError):
            local_media.read_media(self.root, self.family, "video_g2_unique.mp4")

    def test_family_symlink_cannot_escape_media_root(self):
        target = self.root / "elsewhere"
        target.mkdir()
        try:
            (self.root / self.family).symlink_to(target, target_is_directory=True)
        except OSError:
            self.skipTest("Creating symlinks requires Windows developer mode")
        with self.assertRaises(local_media.LocalMediaError):
            local_media.safe_path(self.root, self.family, "video.mp4")

    def test_family_quota_is_reserved_before_processing(self):
        self.publish()
        with self.assertRaises(local_media.LocalMediaFull), self.reserve(family_limit=40000):
            self.fail("Capacity reservation should not succeed")

    def test_global_quota_reserves_all_scratch_space(self):
        with self.assertRaises(local_media.LocalMediaFull), self.reserve(total_limit=100000):
            self.fail("Temporary disk reservation should not succeed")

    def test_host_free_space_floor_is_preserved(self):
        with patch.object(local_media.shutil, "disk_usage", return_value=Mock(free=5000)):
            with self.assertRaises(local_media.LocalMediaFull), self.reserve():
                self.fail("Low disk reservation should not succeed")

    def test_writer_reservation_is_atomic_and_released_on_failure(self):
        with self.reserve():
            with self.assertRaises(local_media.LocalMediaBusy), self.reserve():
                self.fail("Two writers must not reserve simultaneously")
        with self.assertRaises(ValueError), self.reserve():
            raise ValueError("Processing failed")
        with self.reserve():
            pass


class LocalServiceTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        for name, value in {"MEDIA_DIR": self.root, "STORAGE_BACKEND": "local",
                            "MEDIA_SIGNING_SECRET": b"test-private-signing-secret-32-bytes",
                            "AUTH_REQUIRED": True, "STORAGE_BUCKET": "",
                            "REQUIRE_APP_CHECK": False, "MAX_FILE_BYTES": 30000,
                            "LOCAL_TOTAL_BYTES": 2000000, "LOCAL_FAMILY_BYTES": 100000,
                            "LOCAL_FREE_FLOOR_BYTES": 1,
                            "_JOB_SEMAPHORE": asyncio.Semaphore(1)}.items():
            self.stack.enter_context(patch.object(server, name, value))
        self.parent = server.Principal("parent-1", "parent@example.com", {"email_verified": True})
        self.child = server.Principal("child-auth-1", None, {
            "role": "child", "childId": "child-1", "familyId": "family_123", "credentialVersion": 2,
        })
        stage = self.root / "stage.mp4"
        stage.write_bytes(b"v" * 12000)
        self.meta = local_media.publish(self.root, "family_123", "video_g2_unique.mp4", stage, 2, 30000)
        self.client = TestClient(server.app)

    def url(self, principal=None, **overrides):
        arguments = {"principal": principal or self.child, "content_generation": 2,
                     "object_generation": self.meta["generation"], "video_id": "saved_video_1"}
        arguments.update(overrides)
        return server._signed_local_url(request(), "family_123", "video_g2_unique.mp4", **arguments)[0]

    def test_unsigned_request_requires_authentication(self):
        with patch.object(server, "firebase_auth", Mock()):
            response = self.client.get("/media/family_123/video_g2_unique.mp4")
        self.assertEqual(response.status_code, 401)

    def test_signed_range_rechecks_current_family_and_video_access(self):
        with patch.object(server, "_validate_active_child_sync") as member, patch.object(
            server, "_validate_family_content_state_sync", return_value=2
        ) as generation, patch.object(server, "_authorize_video_access_sync") as video:
            response = self.client.get(self.url(), headers={"Range": "bytes=100-199"})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.content, b"v" * 100)
        self.assertEqual(response.headers["cache-control"], "private, no-store")
        member.assert_called_once()
        generation.assert_called_once_with("family_123", 2)
        self.assertEqual(video.call_args.args[2], "saved_video_1")

    def test_reset_revokes_a_previously_valid_signed_url(self):
        url = self.url()
        with patch.object(server, "_validate_active_child_sync"), patch.object(
            server, "_validate_family_content_state_sync",
            side_effect=server.FamilyContentStateConflict("Reset changed generation"),
        ), patch.object(server, "_authorize_video_access_sync") as video:
            response = self.client.get(url)
        self.assertEqual(response.status_code, 409)
        video.assert_not_called()

    def test_suspending_child_revokes_a_previously_valid_signed_url(self):
        url = self.url()
        with patch.object(server, "_validate_active_child_sync", side_effect=PermissionError("Suspended")):
            response = self.client.get(url)
        self.assertEqual(response.status_code, 403)

    def test_unassigning_video_revokes_a_previously_valid_signed_url(self):
        with patch.object(server, "_validate_active_child_sync"), patch.object(
            server, "_validate_family_content_state_sync", return_value=2
        ), patch.object(server, "_authorize_video_access_sync", side_effect=PermissionError("Unassigned")):
            response = self.client.get(self.url())
        self.assertEqual(response.status_code, 403)

    def test_child_cannot_use_a_preview_without_saved_video(self):
        with patch.object(server, "_validate_active_child_sync"), patch.object(
            server, "_validate_family_content_state_sync", return_value=2
        ):
            response = self.client.get(self.url(video_id=""))
        self.assertEqual(response.status_code, 403)

    def test_signature_cannot_be_transferred_to_another_object_generation(self):
        response = self.client.get(self.url(object_generation="0" * 32))
        self.assertEqual(response.status_code, 409)

    def test_signature_context_cannot_be_tampered_or_dropped(self):
        url = self.url()
        with patch.object(server, "firebase_auth", Mock()):
            for invalid in (url + "a", url.split("&context=")[0]):
                with self.subTest(invalid=invalid[-30:]):
                    self.assertEqual(self.client.get(invalid).status_code, 401)

    def test_current_local_refresh_returns_principal_bound_playback(self):
        server.app.dependency_overrides[server.require_principal] = lambda: self.child
        self.addCleanup(server.app.dependency_overrides.clear)
        with patch.object(server, "_validate_active_child_sync"), patch.object(
            server, "_validate_family_content_state_sync", return_value=2
        ), patch.object(server, "_authorize_video_access_sync"):
            response = self.client.post("/api/haevn/media-url", json={
                "media_reference": "family_123/video_g2_unique.mp4", "video_id": "saved_video_1",
                "contentGeneration": 2,
            })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["storage"], "local")
        self.assertIn("&context=", response.json()["videoUrl"])

    def test_health_supports_authenticated_local_storage_without_bucket(self):
        with patch.object(server.shutil, "which", return_value="processor"), patch.object(
            server, "firebase_admin", object()
        ), patch.object(server, "firebase_firestore", object()), patch.object(server, "cloud_storage", None):
            response = self.client.get("/api/haevn/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["storageBackend"], "local")
        self.assertTrue(response.json()["localStorageConfigured"])
        self.assertFalse(response.json()["cloudStorageConfigured"])

    def test_old_frontend_upload_flag_uses_durable_local_storage(self):
        async def fake_download(_url, path, _duration):
            path.write_bytes(b"x" * 12000)
        server.app.dependency_overrides[server.require_parent_principal] = lambda: self.parent
        self.addCleanup(server.app.dependency_overrides.clear)
        with patch.object(server, "resolve_authorized_family", AsyncMock(return_value="family_123")), patch.object(
            server, "validate_family_content_state", AsyncMock(return_value=2)
        ), patch.object(server, "consume_media_quota", AsyncMock()), patch.object(
            server, "_extract_ytdlp_info", AsyncMock(return_value={"id": "gBq2H2a5_5k", "duration": 60})
        ), patch.object(server, "_download_to_path", fake_download):
            response = self.client.post("/api/haevn/download", json={
                "url": "https://youtu.be/gBq2H2a5_5k", "family_id": "family_123",
                "upload_to_firebase": True, "contentGeneration": 2,
            })
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertEqual(result["storage"], "local")
        record = local_media.read_media(self.root, "family_123", result["filename"], 2)
        self.assertEqual(record[1]["size"], 12000)
        self.assertIn("_g2_", result["filename"])

    def test_reset_during_publish_removes_only_abandoned_unique_output(self):
        async def fake_download(_url, path, _duration):
            path.write_bytes(b"x" * 12000)
        async def run():
            with patch.object(server, "validate_family_content_state", AsyncMock(side_effect=[
                2, 2, HTTPException(status_code=409, detail="Reset")
            ])), patch.object(server, "_download_to_path", fake_download):
                with self.assertRaises(HTTPException):
                    await server._download_durable_local(request(), self.parent, "https://youtu.be/gBq2H2a5_5k",
                        "family_123", 2, {"duration": 60}, "gBq2H2a5_5k")
        asyncio.run(run())
        files = sorted(path.name for path in (self.root / "family_123").glob("*.mp4"))
        self.assertEqual(files, ["video_g2_unique.mp4"])

    def test_running_processor_is_stopped_when_disk_headroom_disappears(self):
        async def run():
            with patch.object(server.shutil, "disk_usage", return_value=Mock(free=0)):
                with self.assertRaises(HTTPException) as caught:
                    await server.run_cmd([sys.executable, "-c", "import time; time.sleep(30)"], 3)
                self.assertEqual(caught.exception.status_code, 507)
        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
