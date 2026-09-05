"""Pure unit tests for the media service's security boundaries."""

import hashlib
import hmac
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

os.environ.setdefault("MEDIA_AUTH_REQUIRED", "false")

import server  # noqa: E402  (environment must be set before settings are loaded)


class UrlValidationTests(unittest.TestCase):
    def test_extracts_a_supported_url_from_share_text(self):
        value = server.validate_media_url(
            "A good lesson: https://youtu.be/gBq2H2a5_5k?si=share-token!"
        )
        self.assertEqual(value, "https://youtu.be/gBq2H2a5_5k?si=share-token")

    def test_rejects_http(self):
        with self.assertRaises(HTTPException) as context:
            server.validate_media_url("http://youtu.be/gBq2H2a5_5k")
        self.assertEqual(context.exception.status_code, 400)

    def test_rejects_control_characters_before_spawning_a_processor(self):
        with self.assertRaises(HTTPException) as context:
            server.validate_media_url("https://youtu.be/gBq2H2a5_5k?value=\x00")
        self.assertEqual(context.exception.status_code, 400)

    def test_rejects_lookalike_and_credentials(self):
        invalid_urls = (
            "https://youtube.com.evil.example/watch?v=gBq2H2a5_5k",
            "https://youtube.com@evil.example/watch?v=gBq2H2a5_5k",
            "https://user:password@youtube.com/watch?v=gBq2H2a5_5k",
        )
        for value in invalid_urls:
            with self.subTest(value=value), self.assertRaises(HTTPException):
                server.validate_media_url(value)

    def test_rejects_non_video_page_on_allowed_host(self):
        with self.assertRaises(HTTPException):
            server.validate_media_url("https://www.youtube.com/account")

    def test_accepts_each_supported_video_shape(self):
        supported_urls = (
            "https://www.youtube.com/watch?v=gBq2H2a5_5k",
            "https://www.instagram.com/reel/CrG2jKJA_f1/",
            "https://www.tiktok.com/@science/video/7123456789012345678",
            "https://x.com/NASA/status/1648705345678901248",
            "https://www.facebook.com/watch/?v=1234567890",
            "https://www.facebook.com/share/r/1ABcD_23/",
            "https://m.facebook.com/share/v/1ABcD-23/",
        )
        for value in supported_urls:
            with self.subTest(value=value):
                self.assertEqual(server.validate_media_url(value), value)

    def test_metadata_never_returns_an_expiring_provider_stream_url(self):
        response = server._metadata_response(
            {
                "id": "gBq2H2a5_5k",
                "title": "Lesson",
                "formats": [
                    {
                        "ext": "mp4",
                        "vcodec": "h264",
                        "acodec": "aac",
                        "url": "https://provider.test/expiring-secret",
                    }
                ],
            },
            "https://youtu.be/gBq2H2a5_5k",
        )
        self.assertNotIn("directStreamUrl", response)
        self.assertNotIn("expiring-secret", str(response))


class AuthorizationHelperTests(unittest.TestCase):
    def setUp(self):
        self.parent = server.Principal(
            uid="parent-1",
            email="parent@example.com",
            claims={"email_verified": True},
        )

    @staticmethod
    def _snapshot(data=None, *, exists=True, snapshot_id="family_123"):
        snapshot = Mock()
        snapshot.exists = exists
        snapshot.id = snapshot_id
        snapshot.to_dict.return_value = data or {}
        return snapshot

    def _firestore_for_family(self, family_data, member_data=None, *, member_exists=False):
        family_snapshot = self._snapshot(family_data)
        member_snapshot = self._snapshot(
            member_data, exists=member_exists, snapshot_id=self.parent.uid
        )
        member_document = Mock()
        member_document.get.return_value = member_snapshot
        member_collection = Mock()
        member_collection.document.return_value = member_document
        family_document = Mock()
        family_document.get.return_value = family_snapshot
        family_document.collection.return_value = member_collection
        families = Mock()
        families.document.return_value = family_document
        database = Mock()
        database.collection.return_value = families
        firestore = Mock()
        firestore.client.return_value = database
        return firestore, database, families

    def test_pre_v2_family_membership_accepts_owner_or_active_verified_email(self):
        self.assertTrue(
            server._is_legacy_family_member({"ownerId": "parent-1"}, self.parent)
        )

    def test_deletion_pending_family_rejects_parent_and_child_media_access(self):
        family = {"schemaVersion": 2, "deletionPending": True}
        active_parent = {"role": "parent", "status": "active"}
        self.assertFalse(
            server._family_authorizes_parent(family, True, active_parent, self.parent)
        )

        child = server.Principal(
            uid="child-auth-1",
            email=None,
            claims={"role": "child", "childId": "child-1", "credentialVersion": 1},
        )
        firestore, _, _ = self._firestore_for_family(
            family,
            {"role": "child", "status": "active", "credentialVersion": 1},
            member_exists=True,
        )
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ), self.assertRaises(PermissionError):
            server._validate_active_child_sync(child, "family_123")
        self.assertTrue(
            server._is_legacy_family_member(
                {
                    "ownerId": "someone-else",
                    "members": [
                        {
                            "id": "legacy-parent",
                            "email": "PARENT@example.com",
                            "role": "parent",
                            "status": "active",
                        }
                    ],
                },
                self.parent,
            )
        )

    def test_pre_v2_family_membership_rejects_suspended_member(self):
        self.assertFalse(
            server._is_legacy_family_member(
                {
                    "members": [
                        {
                            "id": "parent-1",
                            "email": "parent@example.com",
                            "role": "parent",
                            "status": "active",
                            "suspended": True,
                        }
                    ]
                },
                self.parent,
            )
        )

    def test_pre_v2_exact_uid_does_not_depend_on_email_fallback(self):
        principal = server.Principal(
            uid="parent-1", email="unverified@example.com", claims={}
        )
        family = {
            "members": [
                {"id": "parent-1", "role": "parent", "status": "active"}
            ]
        }
        self.assertTrue(server._is_legacy_family_member(family, principal))
        self.assertFalse(
            server._is_legacy_family_member(
                {
                    "members": [
                        {
                            "id": "legacy-parent",
                            "email": "unverified@example.com",
                            "role": "parent",
                            "status": "active",
                        }
                    ]
                },
                principal,
            )
        )

    def test_v2_removed_parent_cannot_use_stale_embedded_owner_or_member(self):
        stale_family = {
            "schemaVersion": 2,
            "ownerId": self.parent.uid,
            "memberEmails": [self.parent.email],
            "members": [
                {
                    "id": self.parent.uid,
                    "email": self.parent.email,
                    "role": "parent",
                    "status": "active",
                }
            ],
        }
        firestore, _, _ = self._firestore_for_family(stale_family)
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ), self.assertRaises(PermissionError):
            server._discover_family_sync(self.parent, "family_123")

    def test_malformed_schema_versions_cannot_enable_legacy_membership(self):
        for value in (True, False, "", "   "):
            with self.subTest(schema_version=value):
                self.assertTrue(
                    server._uses_normalized_members({"schemaVersion": value})
                )
                self.assertFalse(
                    server._is_legacy_family_member(
                        {
                            "schemaVersion": value,
                            "ownerId": self.parent.uid,
                        },
                        self.parent,
                    )
                )

    def test_v2_suspended_parent_cannot_fall_back_to_stale_root_members(self):
        stale_family = {
            "schemaVersion": 2,
            "ownerId": self.parent.uid,
            "members": [
                {
                    "id": self.parent.uid,
                    "role": "parent",
                    "status": "active",
                }
            ],
        }
        firestore, _, _ = self._firestore_for_family(
            stale_family,
            {
                "role": "parent",
                "status": "active",
                "suspended": True,
            },
            member_exists=True,
        )
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ), self.assertRaises(PermissionError):
            server._discover_family_sync(self.parent, "family_123")

    def test_pre_v2_family_without_member_document_keeps_legacy_compatibility(self):
        legacy_family = {
            "ownerId": "original-owner",
            "members": [
                {
                    "id": "legacy-parent",
                    "email": "PARENT@example.com",
                    "role": "parent",
                    "status": "active",
                }
            ],
        }
        firestore, _, _ = self._firestore_for_family(legacy_family)
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ):
            self.assertEqual(
                server._discover_family_sync(self.parent, "family_123"),
                "family_123",
            )

    def test_no_family_discovery_prefers_live_users_mapping(self):
        normalized_family = {"schemaVersion": 2, "ownerId": self.parent.uid}
        firestore, database, families = self._firestore_for_family(
            normalized_family,
            {"role": "parent", "status": "active"},
            member_exists=True,
        )
        user_snapshot = self._snapshot(
            {"familyId": "family_123", "role": "parent"},
            snapshot_id=self.parent.uid,
        )
        user_document = Mock()
        user_document.get.return_value = user_snapshot
        users = Mock()
        users.document.return_value = user_document
        database.collection.side_effect = lambda name: users if name == "users" else families

        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ):
            self.assertEqual(
                server._discover_family_sync(self.parent, None), "family_123"
            )
        families.where.assert_not_called()

    def test_stale_users_mapping_cannot_restore_removed_v2_parent(self):
        stale_family = {
            "schemaVersion": 2,
            "ownerId": self.parent.uid,
            "members": [
                {
                    "id": self.parent.uid,
                    "role": "parent",
                    "status": "active",
                }
            ],
        }
        firestore, database, families = self._firestore_for_family(stale_family)
        user_snapshot = self._snapshot(
            {"familyId": "family_123", "role": "parent"},
            snapshot_id=self.parent.uid,
        )
        user_document = Mock()
        user_document.get.return_value = user_snapshot
        users = Mock()
        users.document.return_value = user_document
        database.collection.side_effect = lambda name: users if name == "users" else families

        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ), self.assertRaises(LookupError):
            server._discover_family_sync(self.parent, None)
        families.where.assert_not_called()

    def test_family_and_filename_are_path_safe(self):
        self.assertEqual(server.normalize_family_id("family_123"), "family_123")
        self.assertEqual(server.normalize_filename("safe-video_1.mp4"), "safe-video_1.mp4")
        for value in ("../family", "family/name", "", "family name"):
            with self.subTest(value=value), self.assertRaises(HTTPException):
                server.normalize_family_id(value)
        for value in ("../video.mp4", "video.webm", "video.mp4.exe"):
            with self.subTest(value=value), self.assertRaises(HTTPException):
                server.normalize_filename(value)

    def test_local_media_signature_is_scoped_and_expiring(self):
        original_secret = server.MEDIA_SIGNING_SECRET
        try:
            server.MEDIA_SIGNING_SECRET = b"unit-test-secret"
            expiry = int(time.time()) + 60
            payload = f"family_123/video.mp4:{expiry}".encode("utf-8")
            signature = hmac.new(
                server.MEDIA_SIGNING_SECRET, payload, hashlib.sha256
            ).hexdigest()
            self.assertTrue(
                server._valid_media_signature(
                    "family_123", "video.mp4", str(expiry), signature
                )
            )
            self.assertFalse(
                server._valid_media_signature(
                    "family_other", "video.mp4", str(expiry), signature
                )
            )
        finally:
            server.MEDIA_SIGNING_SECRET = original_secret

    def test_child_can_refresh_only_an_assigned_saved_video(self):
        child = server.Principal(
            uid="child-auth-user",
            email=None,
            claims={"role": "child", "childId": "child_1", "familyId": "family_123"},
        )
        video = {
            "mediaReference": "family_123/video.mp4",
            "recipientIds": ["child_1"],
        }
        server._validate_video_record_access(
            video, child, "family_123/video.mp4"
        )
        with self.assertRaises(PermissionError):
            server._validate_video_record_access(
                {**video, "recipientIds": ["sibling_2"]},
                child,
                "family_123/video.mp4",
            )
        with self.assertRaises(PermissionError):
            server._validate_video_record_access(
                video, child, "family_123/another-video.mp4"
            )


class DownloadPipelineTests(unittest.IsolatedAsyncioTestCase):
    async def test_normalizes_provider_media_to_browser_safe_mp4(self):
        commands: list[list[str]] = []

        async def fake_run(command: list[str], _timeout: int):
            commands.append(command)
            if command[0] == "yt-dlp":
                output_template = Path(command[command.index("-o") + 1])
                source_path = Path(str(output_template).replace("%(ext)s", "webm"))
                source_path.write_bytes(b"s" * 20_000)
                return 0, "", ""
            if command[0] == "ffmpeg":
                Path(command[-1]).write_bytes(b"m" * 20_000)
                return 0, "", ""
            self.fail(f"Unexpected media command: {command[0]}")

        with tempfile.TemporaryDirectory() as temporary_directory, patch.object(
            server, "run_cmd", side_effect=fake_run
        ):
            final_path = Path(temporary_directory) / "family" / "video.mp4"
            await server._download_to_path(
                "https://youtu.be/gBq2H2a5_5k", final_path, 60
            )

            self.assertEqual(final_path.read_bytes(), b"m" * 20_000)

        downloader_command, ffmpeg_command = commands
        self.assertEqual(downloader_command[-1], "https://youtu.be/gBq2H2a5_5k")
        self.assertIn("--sponsorblock-remove", downloader_command)
        self.assertIn("%(ext)s", downloader_command[downloader_command.index("-o") + 1])
        self.assertIn("libx264", ffmpeg_command)
        self.assertIn("-b:v", ffmpeg_command)
        self.assertIn("aac", ffmpeg_command)
        self.assertIn("+faststart", ffmpeg_command)

    async def test_retries_without_sponsorblock_in_a_clean_attempt_directory(self):
        downloader_commands: list[list[str]] = []

        async def fake_run(command: list[str], _timeout: int):
            if command[0] == "yt-dlp":
                downloader_commands.append(command)
                if len(downloader_commands) == 1:
                    return 1, "", ""
                output_template = Path(command[command.index("-o") + 1])
                Path(str(output_template).replace("%(ext)s", "mp4")).write_bytes(
                    b"s" * 20_000
                )
                return 0, "", ""
            Path(command[-1]).write_bytes(b"m" * 20_000)
            return 0, "", ""

        with tempfile.TemporaryDirectory() as temporary_directory, patch.object(
            server, "run_cmd", side_effect=fake_run
        ):
            final_path = Path(temporary_directory) / "family" / "video.mp4"
            await server._download_to_path(
                "https://youtu.be/gBq2H2a5_5k", final_path, 60
            )

        self.assertEqual(len(downloader_commands), 2)
        self.assertIn("--sponsorblock-remove", downloader_commands[0])
        self.assertNotIn("--sponsorblock-remove", downloader_commands[1])
        self.assertNotEqual(
            downloader_commands[0][downloader_commands[0].index("-o") + 1],
            downloader_commands[1][downloader_commands[1].index("-o") + 1],
        )


class MediaQuotaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.parent = server.Principal(
            uid="parent-sensitive-id",
            email="parent@example.com",
            claims={"email_verified": True},
        )

    @staticmethod
    def _snapshot(data=None, *, exists=True):
        snapshot = Mock()
        snapshot.exists = exists
        snapshot.to_dict.return_value = data or {}
        return snapshot

    def _quota_firestore(self, snapshots):
        references = [Mock(), Mock()]
        for reference, snapshot in zip(references, snapshots):
            reference.get.return_value = snapshot
        collection = Mock()
        collection.document.side_effect = references
        transaction = Mock()
        database = Mock()
        database.collection.return_value = collection
        database.transaction.return_value = transaction
        firestore = Mock()
        firestore.client.return_value = database
        firestore.transactional.side_effect = lambda callback: callback
        return firestore, collection, transaction

    def test_quota_configuration_rejects_invalid_or_disabling_values(self):
        for value in ("", "not-a-number", "0", "-1"):
            with self.subTest(value=value), patch.dict(
                os.environ, {"MEDIA_TEST_QUOTA": value}
            ), self.assertRaises(RuntimeError):
                server._env_quota_int("MEDIA_TEST_QUOTA", 10)

    def test_firestore_quota_atomically_charges_user_and_family(self):
        now = datetime(2026, 8, 31, 18, 0, tzinfo=timezone.utc)
        started_at = now - timedelta(seconds=100)
        firestore, collection, transaction = self._quota_firestore(
            [
                self._snapshot({"count": 2, "windowStartedAt": started_at}),
                self._snapshot({"count": 4, "windowStartedAt": started_at}),
            ]
        )
        policy = server.MediaQuotaPolicy(
            user_limit=10, family_limit=20, window_seconds=600
        )
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ), patch.dict(
            server.MEDIA_QUOTA_POLICIES, {"extract": policy}
        ):
            server._consume_media_quota_sync(
                self.parent, "family-sensitive-id", "extract", now
            )

        document_ids = [call.args[0] for call in collection.document.call_args_list]
        self.assertEqual(len(document_ids), 2)
        self.assertTrue(all(len(document_id) == 64 for document_id in document_ids))
        self.assertNotIn("parent-sensitive-id", "".join(document_ids))
        self.assertNotIn("family-sensitive-id", "".join(document_ids))
        writes = [call.args[1] for call in transaction.set.call_args_list]
        self.assertEqual([write["count"] for write in writes], [3, 5])
        self.assertEqual(
            [write["scopeType"] for write in writes], ["user", "family"]
        )

    def test_blocked_scope_charges_neither_scope_and_sets_retry_after(self):
        now = datetime(2026, 8, 31, 18, 0, tzinfo=timezone.utc)
        user_started_at = now - timedelta(seconds=100)
        family_started_at = now - timedelta(seconds=50)
        firestore, _collection, transaction = self._quota_firestore(
            [
                self._snapshot({"count": 2, "windowStartedAt": user_started_at}),
                self._snapshot({"count": 20, "windowStartedAt": family_started_at}),
            ]
        )
        policy = server.MediaQuotaPolicy(
            user_limit=2, family_limit=20, window_seconds=600
        )
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ), patch.dict(
            server.MEDIA_QUOTA_POLICIES, {"download": policy}
        ), self.assertRaises(server.MediaQuotaExceeded) as context:
            server._consume_media_quota_sync(
                self.parent, "family-sensitive-id", "download", now
            )

        self.assertEqual(context.exception.retry_after_seconds, 550)
        transaction.set.assert_not_called()

    def test_malformed_persisted_quota_state_fails_closed(self):
        with self.assertRaises(RuntimeError):
            server._quota_state(
                self._snapshot(
                    {"count": True, "windowStartedAt": "not-a-timestamp"}
                ),
                datetime(2026, 8, 31, 18, 0, tzinfo=timezone.utc),
                600,
            )

    def test_expired_fixed_window_resets_without_ttl_cleanup(self):
        now = datetime(2026, 8, 31, 18, 0, tzinfo=timezone.utc)
        count, started_at = server._quota_state(
            self._snapshot(
                {
                    "count": 999,
                    "windowStartedAt": now - timedelta(seconds=601),
                }
            ),
            now,
            600,
        )
        self.assertEqual(count, 0)
        self.assertEqual(started_at, now)

    async def test_production_quota_backend_failure_fails_closed(self):
        with patch.object(
            server,
            "_consume_media_quota_sync",
            side_effect=RuntimeError("backend unavailable"),
        ), self.assertRaises(HTTPException) as context:
            await server.consume_media_quota(
                self.parent, "family_123", "extract"
            )

        self.assertEqual(context.exception.status_code, 503)
        self.assertEqual(
            context.exception.detail,
            "Media usage limits are temporarily unavailable.",
        )

    async def test_exhausted_quota_returns_retry_after(self):
        with patch.object(
            server,
            "_consume_media_quota_sync",
            side_effect=server.MediaQuotaExceeded(321),
        ), self.assertRaises(HTTPException) as context:
            await server.consume_media_quota(
                self.parent, "family_123", "download"
            )

        self.assertEqual(context.exception.status_code, 429)
        self.assertEqual(context.exception.headers, {"Retry-After": "321"})

    async def test_local_development_does_not_write_quota_state(self):
        local_principal = server.Principal(
            uid="local-development",
            email=None,
            claims={},
            authentication_disabled=True,
        )
        with patch.object(server, "_consume_media_quota_sync") as consume_mock:
            await server.consume_media_quota(
                local_principal, "local-development", "download"
            )
        consume_mock.assert_not_called()


class ContentGenerationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.parent = server.Principal(
            uid="parent-1",
            email="parent@example.com",
            claims={"email_verified": True},
        )

    @staticmethod
    def _content_firestore(family_data, *, exists=True):
        snapshot = Mock()
        snapshot.exists = exists
        snapshot.to_dict.return_value = family_data
        family_document = Mock()
        family_document.get.return_value = snapshot
        families = Mock()
        families.document.return_value = family_document
        database = Mock()
        database.collection.return_value = families
        firestore = Mock()
        firestore.client.return_value = database
        return firestore

    def test_legacy_generation_zero_is_valid_and_reset_states_fail_closed(self):
        firestore = self._content_firestore({})
        with patch.object(server, "firebase_firestore", firestore), patch.object(
            server, "_firebase_app", return_value=object()
        ):
            self.assertEqual(
                server._validate_family_content_state_sync("family_123", 0), 0
            )
            with self.assertRaises(server.FamilyContentStateConflict):
                server._validate_family_content_state_sync("family_123", 1)

        for family_data in (
            {"contentGeneration": 4, "contentResetInProgress": True},
            {"contentGeneration": 4, "deletionPending": True},
        ):
            with self.subTest(family_data=family_data), patch.object(
                server,
                "firebase_firestore",
                self._content_firestore(family_data),
            ), patch.object(server, "_firebase_app", return_value=object()), self.assertRaises(
                server.FamilyContentStateConflict
            ):
                server._validate_family_content_state_sync("family_123", 4)

    async def test_authenticated_request_requires_content_generation(self):
        with self.assertRaises(HTTPException) as context:
            await server.validate_family_content_state(
                self.parent, "family_123", None
            )
        self.assertEqual(context.exception.status_code, 409)

    async def test_extract_rechecks_generation_after_provider_work(self):
        state_mock = AsyncMock(return_value=3)
        with patch.object(
            server,
            "resolve_authorized_family",
            AsyncMock(return_value="family_123"),
        ), patch.object(server, "validate_family_content_state", state_mock), patch.object(
            server, "consume_media_quota", AsyncMock()
        ), patch.object(
            server,
            "_extract_ytdlp_info",
            AsyncMock(return_value={"id": "gBq2H2a5_5k", "duration": 60}),
        ):
            response = await server.extract_metadata(
                server.ExtractRequest(
                    **{
                        "url": "https://youtu.be/gBq2H2a5_5k",
                        "family_id": "family_123",
                        "contentGeneration": 3,
                    }
                ),
                self.parent,
            )

        self.assertEqual(response["contentGeneration"], 3)
        self.assertEqual(state_mock.await_count, 2)
        self.assertFalse(state_mock.await_args_list[0].kwargs.get("reauthorize", False))
        self.assertTrue(state_mock.await_args_list[1].kwargs["reauthorize"])

    async def test_post_upload_generation_mismatch_deletes_only_that_generation(self):
        async def fake_download(_url, final_path, _duration=0):
            final_path.parent.mkdir(parents=True, exist_ok=True)
            final_path.write_bytes(b"v" * 20_000)

        state_mock = AsyncMock(
            side_effect=[
                5,
                5,
                HTTPException(status_code=409, detail="generation changed"),
            ]
        )
        delete_mock = Mock()
        with tempfile.TemporaryDirectory() as temporary_directory, patch.object(
            server, "MEDIA_DIR", Path(temporary_directory)
        ), patch.object(server, "STORAGE_BUCKET", "test-bucket"), patch.object(
            server,
            "resolve_authorized_family",
            AsyncMock(return_value="family_123"),
        ), patch.object(server, "validate_family_content_state", state_mock), patch.object(
            server, "consume_media_quota", AsyncMock()
        ), patch.object(
            server,
            "_extract_ytdlp_info",
            AsyncMock(return_value={"id": "gBq2H2a5_5k", "duration": 60}),
        ), patch.object(server, "_existing_cloud_media_sync", return_value=None), patch.object(
            server, "_download_to_path", fake_download
        ), patch.object(
            server,
            "_upload_to_cloud_sync",
            return_value=(
                "https://storage.test/signed",
                "2026-08-31T18:00:00+00:00",
                77,
            ),
        ), patch.object(
            server, "_delete_cloud_media_generation_sync", delete_mock
        ), self.assertRaises(HTTPException) as context:
            try:
                await server.download_clean_video(
                    server.DownloadRequest(
                        **{
                            "url": "https://youtu.be/gBq2H2a5_5k",
                            "family_id": "family_123",
                            "upload_to_firebase": True,
                            "contentGeneration": 5,
                        }
                    ),
                    Mock(base_url="https://media.test/"),
                    self.parent,
                )
            finally:
                self.assertFalse(
                    (
                        Path(temporary_directory)
                        / "family_123"
                        / "gBq2H2a5_5k.mp4"
                    ).exists()
                )

        self.assertEqual(context.exception.status_code, 409)
        delete_mock.assert_called_once_with(
            "family_123", "gBq2H2a5_5k.mp4", 77
        )

    def test_cloud_upload_tags_content_generation_and_is_write_conditional(self):
        blob = Mock()
        blob.exists.return_value = False
        blob.metadata = None
        blob.generation = None

        def finish_upload(*_args, **_kwargs):
            blob.generation = 77

        blob.upload_from_filename.side_effect = finish_upload
        bucket = Mock()
        bucket.blob.return_value = blob
        client = Mock()
        client.bucket.return_value = bucket
        storage = Mock()
        storage.Client.return_value = client
        with tempfile.TemporaryDirectory() as temporary_directory:
            local_path = Path(temporary_directory) / "video.mp4"
            local_path.write_bytes(b"v" * 20_000)
            with patch.object(server, "cloud_storage", storage), patch.object(
                server, "STORAGE_BUCKET", "test-bucket"
            ), patch.object(
                server,
                "_generate_cloud_signed_url",
                return_value=("https://storage.test/signed", "expires"),
            ):
                result = server._upload_to_cloud_sync(
                    local_path, "family_123", "video.mp4", 5
                )

        self.assertEqual(result, ("https://storage.test/signed", "expires", 77))
        self.assertEqual(blob.metadata, {"contentGeneration": "5"})
        self.assertEqual(
            blob.upload_from_filename.call_args.kwargs["if_generation_match"], 0
        )

    def test_cloud_cache_from_another_generation_is_not_returned(self):
        blob = Mock()
        blob.exists.return_value = True
        blob.metadata = {"contentGeneration": "4"}
        blob.size = 20_000
        bucket = Mock()
        bucket.blob.return_value = blob
        client = Mock()
        client.bucket.return_value = bucket
        storage = Mock()
        storage.Client.return_value = client
        with patch.object(server, "cloud_storage", storage), patch.object(
            server, "STORAGE_BUCKET", "test-bucket"
        ), patch.object(server, "_generate_cloud_signed_url") as signing_mock:
            cached = server._existing_cloud_media_sync(
                "family_123", "video.mp4", 5
            )

        self.assertIsNone(cached)
        signing_mock.assert_not_called()


class ApiContractTests(unittest.TestCase):
    def setUp(self):
        # Contract tests exercise routing and media behavior without depending
        # on the host's production environment. Authentication-specific cases
        # below explicitly enable and mock the real verification path.
        self.auth_patcher = patch.object(server, "AUTH_REQUIRED", False)
        self.app_check_patcher = patch.object(server, "REQUIRE_APP_CHECK", False)
        self.auth_patcher.start()
        self.app_check_patcher.start()
        self.addCleanup(self.auth_patcher.stop)
        self.addCleanup(self.app_check_patcher.stop)
        self.client = TestClient(server.app)

    def test_extract_url_endpoint_enforces_provider_validation(self):
        accepted = self.client.post(
            "/api/haevn/extract-url",
            json={"text": "Watch https://youtu.be/gBq2H2a5_5k now"},
        )
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(accepted.json()["safe_id"], "gBq2H2a5_5k")

        rejected = self.client.post(
            "/api/haevn/extract-url",
            json={"text": "https://example.com/video.mp4"},
        )
        self.assertEqual(rejected.status_code, 400)

    def test_media_operations_require_a_bearer_token_when_auth_is_enabled(self):
        with patch.object(server, "AUTH_REQUIRED", True), patch.object(
            server, "REQUIRE_APP_CHECK", False
        ), patch.object(
            server, "firebase_auth", object()
        ):
            response = self.client.post(
                "/api/haevn/extract-url",
                json={"text": "https://youtu.be/gBq2H2a5_5k"},
            )
        self.assertEqual(response.status_code, 401)
        self.assertNotIn("gBq2H2a5_5k", response.text)

    def test_app_check_is_required_before_firebase_auth_when_enabled(self):
        firebase_auth = Mock()
        firebase_app_check = Mock()
        with patch.object(server, "AUTH_REQUIRED", True), patch.object(
            server, "REQUIRE_APP_CHECK", True
        ), patch.object(server, "firebase_auth", firebase_auth), patch.object(
            server, "firebase_app_check", firebase_app_check
        ):
            response = self.client.post(
                "/api/haevn/extract-url",
                json={"text": "https://youtu.be/gBq2H2a5_5k"},
                headers={"Authorization": "Bearer valid-id-token"},
            )

        self.assertEqual(response.status_code, 401)
        self.assertEqual(
            response.json()["detail"], "A Firebase App Check token is required."
        )
        firebase_app_check.verify_token.assert_not_called()
        firebase_auth.verify_id_token.assert_not_called()

    def test_invalid_app_check_token_is_rejected_before_firebase_auth(self):
        firebase_auth = Mock()
        firebase_app_check = Mock()
        firebase_app_check.verify_token.side_effect = ValueError("invalid")
        firebase_app = object()
        with patch.object(server, "AUTH_REQUIRED", True), patch.object(
            server, "REQUIRE_APP_CHECK", True
        ), patch.object(server, "firebase_auth", firebase_auth), patch.object(
            server, "firebase_app_check", firebase_app_check
        ), patch.object(server, "_firebase_app", return_value=firebase_app):
            response = self.client.post(
                "/api/haevn/extract-url",
                json={"text": "https://youtu.be/gBq2H2a5_5k"},
                headers={
                    "Authorization": "Bearer valid-id-token",
                    "X-Firebase-AppCheck": "invalid-app-check-token",
                },
            )

        self.assertEqual(response.status_code, 401)
        self.assertEqual(
            response.json()["detail"],
            "The Firebase App Check token is invalid or expired.",
        )
        firebase_app_check.verify_token.assert_called_once_with(
            "invalid-app-check-token", firebase_app
        )
        firebase_auth.verify_id_token.assert_not_called()

    def test_valid_app_check_is_verified_before_firebase_id_token(self):
        verification_order = []
        firebase_app = object()
        firebase_auth = Mock()
        firebase_app_check = Mock()

        def verify_app_check(_token, _app):
            verification_order.append("app_check")
            return {"app_id": "test-app"}

        def verify_id_token(_token, _app, _check_revoked):
            verification_order.append("id_token")
            return {
                "uid": "parent-1",
                "email": "parent@example.com",
                "email_verified": True,
            }

        firebase_app_check.verify_token.side_effect = verify_app_check
        firebase_auth.verify_id_token.side_effect = verify_id_token
        with patch.object(server, "AUTH_REQUIRED", True), patch.object(
            server, "REQUIRE_APP_CHECK", True
        ), patch.object(server, "firebase_auth", firebase_auth), patch.object(
            server, "firebase_app_check", firebase_app_check
        ), patch.object(server, "_firebase_app", return_value=firebase_app):
            response = self.client.post(
                "/api/haevn/extract-url",
                json={"text": "https://youtu.be/gBq2H2a5_5k"},
                headers={
                    "Authorization": "Bearer valid-id-token",
                    "X-Firebase-AppCheck": "valid-app-check-token",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(verification_order, ["app_check", "id_token"])
        firebase_app_check.verify_token.assert_called_once_with(
            "valid-app-check-token", firebase_app
        )
        firebase_auth.verify_id_token.assert_called_once_with(
            "valid-id-token", firebase_app, server.VERIFY_REVOKED_TOKENS
        )

    def test_health_stays_public_when_app_check_is_required(self):
        firebase_app_check = Mock()
        with patch.object(server, "AUTH_REQUIRED", True), patch.object(
            server, "REQUIRE_APP_CHECK", True
        ), patch.object(server, "firebase_admin", object()), patch.object(
            server, "firebase_app_check", firebase_app_check
        ), patch.object(server, "firebase_firestore", object()), patch.object(
            server, "cloud_storage", object()
        ), patch.object(
            server, "STORAGE_BUCKET", "test-bucket"
        ), patch.object(server.shutil, "which", return_value="/usr/bin/tool"):
            response = self.client.get("/api/haevn/health")

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["appCheckRequired"])
        self.assertTrue(response.json()["firebaseAppCheckAvailable"])
        firebase_app_check.verify_token.assert_not_called()

    def test_cors_preflight_allows_app_check_header(self):
        response = self.client.options(
            "/api/haevn/extract-url",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": (
                    "authorization,content-type,x-firebase-appcheck"
                ),
            },
        )

        self.assertEqual(response.status_code, 200)
        self.assertIn(
            "x-firebase-appcheck",
            response.headers["access-control-allow-headers"].lower(),
        )

    def test_cors_preflight_allows_capacitor_8_android_origin(self):
        response = self.client.options(
            "/api/haevn/extract-url",
            headers={
                "Origin": "https://localhost",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type",
            },
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("access-control-allow-origin"), "https://localhost")

    def test_download_contract_returns_a_family_scoped_local_url_in_dev(self):
        async def fake_download(
            _url: str, final_path: Path, _duration: int = 0
        ) -> None:
            final_path.parent.mkdir(parents=True, exist_ok=True)
            final_path.write_bytes(b"v" * 20_000)

        with tempfile.TemporaryDirectory() as temporary_directory, patch.object(
            server, "MEDIA_DIR", Path(temporary_directory)
        ), patch.object(
            server,
            "_extract_ytdlp_info",
            AsyncMock(return_value={"id": "gBq2H2a5_5k", "duration": 60}),
        ), patch.object(server, "_download_to_path", fake_download):
            with patch.object(
                server, "consume_media_quota", AsyncMock()
            ) as quota_mock:
                response = self.client.post(
                    "/api/haevn/download",
                    json={
                        "url": "https://youtu.be/gBq2H2a5_5k",
                        "family_id": "family_123",
                        "upload_to_firebase": False,
                    },
                )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["storage"], "local")
        self.assertEqual(payload["familyId"], "family_123")
        self.assertEqual(payload["mediaReference"], "family_123/gBq2H2a5_5k.mp4")
        self.assertTrue(payload["videoUrlExpiresAt"])
        self.assertIn("/media/family_123/gBq2H2a5_5k.mp4", payload["videoUrl"])
        self.assertEqual(quota_mock.await_count, 1)
        self.assertEqual(quota_mock.await_args.args[1:], ("family_123", "download"))

    def test_extract_charges_the_durable_extract_quota(self):
        quota_mock = AsyncMock()
        with patch.object(
            server,
            "_extract_ytdlp_info",
            AsyncMock(return_value={"id": "gBq2H2a5_5k", "duration": 60}),
        ), patch.object(server, "consume_media_quota", quota_mock):
            response = self.client.post(
                "/api/haevn/extract",
                json={
                    "url": "https://youtu.be/gBq2H2a5_5k",
                    "family_id": "family_123",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(quota_mock.await_count, 1)
        self.assertEqual(quota_mock.await_args.args[1:], ("family_123", "extract"))

    def test_quota_denial_prevents_provider_extraction(self):
        provider_mock = AsyncMock()
        with patch.object(
            server, "_extract_ytdlp_info", provider_mock
        ), patch.object(
            server,
            "consume_media_quota",
            AsyncMock(
                side_effect=HTTPException(
                    status_code=429,
                    detail="Media processing has reached its temporary usage limit.",
                    headers={"Retry-After": "60"},
                )
            ),
        ):
            response = self.client.post(
                "/api/haevn/extract",
                json={
                    "url": "https://youtu.be/gBq2H2a5_5k",
                    "family_id": "family_123",
                },
                headers={"Origin": "http://localhost:5173"},
            )

        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers["retry-after"], "60")
        self.assertIn(
            "retry-after",
            response.headers["access-control-expose-headers"].lower(),
        )
        provider_mock.assert_not_awaited()

    def test_existing_cloud_object_returns_a_short_lived_cached_url(self):
        signed_url = "https://storage.googleapis.test/signed-video"
        expires_at = "2026-08-31T18:00:00+00:00"
        with patch.object(server, "STORAGE_BUCKET", "test-bucket"), patch.object(
            server,
            "_extract_ytdlp_info",
            AsyncMock(return_value={"id": "gBq2H2a5_5k", "duration": 60}),
        ), patch.object(
            server,
            "_existing_cloud_media_sync",
            return_value=(signed_url, 20_000, expires_at),
        ), patch.object(server, "_download_to_path", AsyncMock()) as download_mock:
            response = self.client.post(
                "/api/haevn/download",
                json={
                    "url": "https://youtu.be/gBq2H2a5_5k",
                    "family_id": "family_123",
                    "upload_to_firebase": True,
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["videoUrl"], signed_url)
        self.assertEqual(response.json()["videoUrlExpiresAt"], expires_at)
        self.assertEqual(response.json()["storage"], "firebase")
        self.assertTrue(response.json()["cached"])
        download_mock.assert_not_awaited()

    def test_refresh_endpoint_exchanges_a_non_secret_reference(self):
        signed_url = "https://storage.googleapis.test/refreshed-video"
        quota_mock = AsyncMock()
        with patch.object(server, "STORAGE_BUCKET", "test-bucket"), patch.object(
            server,
            "_existing_cloud_media_sync",
            return_value=(signed_url, 20_000, "2026-08-31T18:00:00+00:00"),
        ), patch.object(server, "consume_media_quota", quota_mock):
            response = self.client.post(
                "/api/haevn/media-url",
                json={
                    "media_reference": "family_123/video.mp4",
                    "video_id": "share_123",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["videoUrl"], signed_url)
        self.assertEqual(response.json()["mediaReference"], "family_123/video.mp4")
        quota_mock.assert_not_awaited()

    def test_legacy_permanent_download_token_is_removed(self):
        class FakeBlob:
            metadata = {
                "firebaseStorageDownloadTokens": "permanent-secret",
                "owner": "family_123",
            }
            patched = False

            def patch(self, **_kwargs):
                self.patched = True

        blob = FakeBlob()
        server._remove_legacy_download_token(blob)
        self.assertEqual(blob.metadata, {"owner": "family_123"})
        self.assertEqual(blob.cache_control, "private, max-age=300")
        self.assertTrue(blob.patched)

    def test_local_stream_supports_valid_ranges_and_rejects_invalid_ranges(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            media_root = Path(temporary_directory)
            family_directory = media_root / "family_123"
            family_directory.mkdir()
            (family_directory / "video.mp4").write_bytes(b"0123456789")
            with patch.object(server, "MEDIA_DIR", media_root), patch.object(
                server, "consume_media_quota", AsyncMock()
            ) as quota_mock:
                partial = self.client.get(
                    "/media/family_123/video.mp4",
                    headers={"Range": "bytes=2-5"},
                )
                suffix = self.client.get(
                    "/media/family_123/video.mp4",
                    headers={"Range": "bytes=-3"},
                )
                invalid = self.client.get(
                    "/media/family_123/video.mp4",
                    headers={"Range": "bytes=20-30"},
                )

        self.assertEqual(partial.status_code, 206)
        self.assertEqual(partial.content, b"2345")
        self.assertEqual(partial.headers["content-range"], "bytes 2-5/10")
        self.assertEqual(suffix.status_code, 206)
        self.assertEqual(suffix.content, b"789")
        self.assertEqual(suffix.headers["content-range"], "bytes 7-9/10")
        self.assertEqual(invalid.status_code, 416)
        quota_mock.assert_not_awaited()

    def test_child_bearer_stream_requires_an_assigned_saved_video(self):
        child = server.Principal(
            uid="child-auth-user",
            email=None,
            claims={"role": "child", "childId": "child_1", "familyId": "family_123"},
        )
        authorize_mock = Mock()
        with tempfile.TemporaryDirectory() as temporary_directory:
            media_root = Path(temporary_directory)
            family_directory = media_root / "family_123"
            family_directory.mkdir()
            (family_directory / "video.mp4").write_bytes(b"0123456789")
            with patch.object(server, "MEDIA_DIR", media_root), patch.object(
                server, "AUTH_REQUIRED", True
            ), patch.object(
                server, "_valid_media_signature", return_value=False
            ), patch.object(
                server, "require_principal", AsyncMock(return_value=child)
            ), patch.object(
                server,
                "resolve_authorized_family",
                AsyncMock(return_value="family_123"),
            ), patch.object(
                server, "_authorize_video_access_sync", authorize_mock
            ):
                allowed = self.client.get(
                    "/media/family_123/video.mp4?video_id=share_123",
                    headers={"Authorization": "Bearer child-token"},
                )
                denied = self.client.get(
                    "/media/family_123/video.mp4",
                    headers={"Authorization": "Bearer child-token"},
                )

        self.assertEqual(allowed.status_code, 200)
        self.assertEqual(denied.status_code, 403)
        authorize_mock.assert_called_once_with(
            child,
            "family_123",
            "share_123",
            "family_123/video.mp4",
        )


if __name__ == "__main__":
    unittest.main()
